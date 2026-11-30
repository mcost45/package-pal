using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml;
using System.Xml.Linq;
using Microsoft.Build.Construction;
using Microsoft.Build.Definition;
using Microsoft.Build.Evaluation;
using Microsoft.Build.Evaluation.Context;
using Microsoft.Build.Execution;
using NuGet.Packaging;
using NuGet.Versioning;

namespace PackagePal;

internal record EditStep(string Path, string[] Solutions, string? Dependency, string Version, Dictionary<string, Edit> Edits);
internal record PlannedPackage(string Path, string[] Solutions, string Name, string Version);
internal record WorkspacePlan(PlannedPackage[] Packages, Dictionary<string, string[]> Solutions);
internal record Edit(string Before, string Value);
internal record Change(string Content, byte[]? Bytes);
internal record StepResult(HashSet<string> ChangedPaths, string? VersionForBump);
internal record EditResult(List<StepResult> Steps, Dictionary<string, Change> Files);
internal record ScanResult(Package[] Packages, Dictionary<string, string[]> Solutions, HashSet<string> Warnings);
internal record Source(string Key, string Path, string Name, string Value, string Part, string Encoding,
    string? Range = null, bool Wrapped = false, Source? Expression = null);
internal record Slot(Source Source, Action<string>? Write, Slot? Expression = null, string? Problem = null)
{
    public IEnumerable<Slot> Declarations()
    {
        yield return this;
        if (Expression != null) yield return Expression;
    }
}
internal record Package(string Path, string[] Solutions, string Name, string Version, string RawContent, string Encoding,
    IEnumerable<string> LocalDependencies, Source[] Own, Dictionary<string, Source[]> References)
{
    // A nonzero revision sorts above even the stable three-component version.
    // Its next three-component bump must advance the numeric base.
    public static string? IncrementBase(string original, NuGetVersion v)
    {
        var normalized = new NuGetVersion(v.Major, v.Minor, v.Patch, v.Version.Revision > 0 ? "" : v.Release).ToNormalizedString();
        return normalized == original ? null : normalized;
    }
    public string? VersionForBump => NuGetVersion.TryParse(Version, out var v) ? IncrementBase(Version, v) : null;
}

internal sealed partial class Workspace : IDisposable
{
    private static readonly StringComparer Ids = StringComparer.OrdinalIgnoreCase;
    private static readonly StringComparer Paths = OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;
    // Declaration keys cross process and evaluation boundaries. MSBuild may first open a
    // shared import under a different spelling each time on Windows.
    private static string PathKey(string path) => OperatingSystem.IsWindows() ? path.ToUpperInvariant() : path;
    [GeneratedRegex(@"^\$\(([\w.-]+)\)$")]
    private static partial Regex PropertyAlias();
    // NuGet 6.13 moved VersionOverride selection into restore graph construction,
    // applying it even to references outside central package management.
    private static readonly bool NonCentralVersionOverrides = typeof(NuGetVersion).Assembly.GetName().Version >= new Version(6, 13);
    private readonly ProjectCollection projects = new();
    private readonly EvaluationContext evaluation = EvaluationContext.Create(EvaluationContext.SharingPolicy.Shared);
    private readonly string root;
    private sealed record SolutionContext(Dictionary<string, string> Properties,
        Dictionary<string, ProjectConfigurationInSolution?> Configurations, ILookup<string, string> Dependencies);
    private readonly Dictionary<string, SolutionContext> solutions = new(Paths);
    private sealed record Evaluation(string? Solution, Dictionary<string, string> Globals);
    private readonly Dictionary<Project, Evaluation> contexts = new();
    private readonly Dictionary<ProjectRootElement, Dictionary<ProjectElementContainer, string>> itemKeys = new();
    private readonly ResponseFiles responseFiles = new();
    private readonly HashSet<string> warnings = new();
    private sealed record Nuspec(string Path, (string Name, string Version) Identity, IEnumerable<PackageDependencyGroup> Dependencies);
    private readonly Dictionary<(string Path, string Properties), Nuspec> nuspecs = new();

    public Workspace(string root, Dictionary<string, string>? files)
    {
        this.root = root;
        // Register staged documents under their original absolute paths, so MSBuild resolves
        // relative imports and evaluates previews exactly as it would evaluate files on disk.
        if (files == null) return;
        foreach (var (path, text) in files)
        {
            // The normalizing XmlReader replaces CRLF in untouched source text.
            using var reader = new XmlTextReader(new StringReader(text.TrimStart('\uFEFF'))) { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null };
            var document = ProjectRootElement.Create(reader, projects, preserveFormatting: true);
            document.FullPath = path;
        }
    }

    public void Dispose()
    {
        projects.UnloadAllProjects();
        projects.Dispose();
    }

    private static bool UsePackRelease =>
        !Ids.Equals(Environment.GetEnvironmentVariable("DOTNET_CLI_DISABLE_PUBLISH_AND_PACK_RELEASE"), "true");

    private SolutionContext Solution(string path)
    {
        if (solutions.TryGetValue(path, out var cached)) return cached;
        var solution = SolutionFile.Parse(path);
        var globals = responseFiles.For(path);
        var config = globals.GetValueOrDefault("Configuration");
        var platform = globals.GetValueOrDefault("Platform") ?? Environment.GetEnvironmentVariable("Platform") ?? solution.GetDefaultPlatformName();
        if (UsePackRelease)
        {
            // dotnet pack selects one configuration for the solution, then MSBuild maps it to each project.
            var choices = solution.ProjectsInOrder.Where(IsProject)
                .Select(p => ProbePackRelease(p.AbsolutePath))
                .Where(value => value.Length > 0).Distinct(Ids).ToArray();
            if (choices.Length > 1)
                throw new InvalidOperationException($"Projects in '{path}' disagree on PackRelease. Set a common PackRelease value or disable automatic pack configuration.");
            if (Ids.Equals(choices.FirstOrDefault(), "true")) config = "Release";
        }
        config ??= Environment.GetEnvironmentVariable("Configuration") ?? solution.GetDefaultConfigurationName();
        var selected = $"{config}|{platform}";
        if (!solution.SolutionConfigurations.Any(c => Ids.Equals(c.FullName, selected)))
            throw new InvalidOperationException($"MSB4126: The specified solution configuration '{selected}' is invalid for '{path}'.");
        var directory = Path.GetDirectoryName(path)!;
        if (!Path.EndsInDirectorySeparator(directory)) directory += Path.DirectorySeparatorChar;
        var properties = new Dictionary<string, string>(globals, Ids) {
            ["BuildingSolutionFile"] = "true",
            ["_IsPacking"] = "true",
            ["SolutionPath"] = ProjectCollection.Escape(path),
            ["SolutionDir"] = ProjectCollection.Escape(directory),
            ["SolutionFileName"] = ProjectCollection.Escape(Path.GetFileName(path)),
            ["SolutionName"] = ProjectCollection.Escape(Path.GetFileNameWithoutExtension(path)),
            ["SolutionExt"] = ProjectCollection.Escape(Path.GetExtension(path))
        };
        if (!string.IsNullOrEmpty(config)) properties["Configuration"] = config;
        if (!string.IsNullOrEmpty(platform)) properties["Platform"] = platform;
        var configurations = new Dictionary<string, ProjectConfigurationInSolution?>(Paths);
        var dependencies = new List<(string From, string To)>();
        var contents = new XElement("SolutionConfiguration");
        foreach (var entry in solution.ProjectsInOrder)
        {
            entry.ProjectConfigurations.TryGetValue(selected, out var mapped);
            if (IsProject(entry)) configurations[entry.AbsolutePath] = mapped;
            if (mapped == null) continue;
            var item = new XElement("ProjectConfiguration", new XAttribute("Project", entry.ProjectGuid),
                new XAttribute("AbsolutePath", entry.AbsolutePath), new XAttribute("BuildProjectInSolution", mapped.IncludeInBuild.ToString()), mapped.FullName);
            foreach (var guid in entry.Dependencies)
            {
                var dependency = solution.ProjectsByGuid[guid];
                if (dependency.ProjectType == SolutionProjectType.KnownToBeMSBuildFormat &&
                    dependency.ProjectConfigurations.TryGetValue(selected, out var depConfig) && depConfig.IncludeInBuild)
                {
                    item.Add(new XElement("ProjectDependency", new XAttribute("Project", guid)));
                    if (mapped.IncludeInBuild && IsProject(dependency)) dependencies.Add((entry.AbsolutePath, dependency.AbsolutePath));
                }
            }
            contents.Add(item);
        }
        properties["CurrentSolutionConfigurationContents"] = ProjectCollection.Escape(contents.ToString());
        return solutions[path] = new(properties, configurations, dependencies.ToLookup(edge => edge.From, edge => edge.To, Paths));
    }

    private static void MapConfiguration(Dictionary<string, string> globals, SolutionContext solution, string path)
    {
        if (solution.Configurations.GetValueOrDefault(path) is {} mapped)
        {
            globals["Configuration"] = mapped.ConfigurationName;
            globals["Platform"] = mapped.PlatformName;
        }
    }

    private static bool IsProject(ProjectInSolution entry) =>
        entry.ProjectType != SolutionProjectType.SolutionFolder && entry.AbsolutePath.EndsWith("proj", StringComparison.OrdinalIgnoreCase);

    private string ProbePackRelease(string path)
    {
        // A project may require solution properties even to resolve its imports. The CLI
        // skips such a probe; the subsequent evaluation has the real solution context.
        // The CLI probes before MSBuild applies auto-response files.
        try { return Evaluate(path, null, new(Ids)).GetPropertyValue("PackRelease"); }
        catch (Microsoft.Build.Exceptions.InvalidProjectFileException) { return ""; }
    }

    private Project Evaluate(string path, string? solution, Dictionary<string, string> globals)
    {
        foreach (var loaded in projects.GetLoadedProjects(path))
        {
            var previous = contexts[loaded].Globals;
            if (previous.Count == globals.Count && globals.All(pair => previous.GetValueOrDefault(pair.Key) == pair.Value))
            {
                loaded.ReevaluateIfNecessary(evaluation);
                return loaded;
            }
        }
        var document = ProjectRootElement.Open(path, projects, preserveFormatting: true);
        var project = Project.FromProjectRootElement(document, new ProjectOptions {
            ProjectCollection = projects, GlobalProperties = globals, EvaluationContext = evaluation,
            LoadSettings = ProjectLoadSettings.DoNotEvaluateElementsWithFalseCondition
        });
        contexts.Add(project, new(solution, globals));
        return project;
    }

    private Project PackProject(string path, string? solutionPath)
    {
        if (solutionPath != null)
        {
            var solution = Solution(solutionPath);
            var mapped = new Dictionary<string, string>(solution.Properties, Ids);
            MapConfiguration(mapped, solution, path);
            return Evaluate(path, solutionPath, mapped);
        }
        var globals = new Dictionary<string, string>(responseFiles.For(path), Ids);
        if (UsePackRelease && Ids.Equals(ProbePackRelease(path), "true")) globals["Configuration"] = "Release";
        globals["_IsPacking"] = "true";
        return Evaluate(path, null, globals);
    }

    private Project[] OuterBuilds(string path, string[] solutions) => solutions.Length == 0 ?
        [PackProject(path, null)] : solutions.Select(solution => PackProject(path, solution)).ToArray();

    private Project[] Frameworks(Project project)
    {
        var context = contexts[project];
        if (!Ids.Equals(project.GetPropertyValue("IsCrossTargetingBuild"), "true")) return [project];
        var frameworks = project.GetPropertyValue("TargetFrameworks").Split(';',
            StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        return frameworks.Length == 0 ? [project] :
            frameworks.Distinct(Ids).Select(tfm => Evaluate(project.FullPath, context.Solution,
                new(context.Globals, Ids) { ["TargetFramework"] = tfm })).ToArray();
    }

    private static IEnumerable<string> Entries(string escaped) =>
        escaped.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

    private static void SetProperties(Dictionary<string, string> properties, IEnumerable<string> assignments, string origin)
    {
        foreach (var assignment in assignments)
        {
            var equals = assignment.IndexOf('=');
            if (equals < 1) throw new InvalidOperationException($"Invalid property '{assignment}' in {origin}.");
            properties[assignment[..equals].Trim()] = assignment[(equals + 1)..].Trim();
        }
    }

    private Project? ReferencedProject(Project parent, ProjectItem reference)
    {
        var path = reference.GetMetadataValue("FullPath");
        if (!File.Exists(path))
        {
            var message = $"MSB9008: The referenced project '{path}' does not exist. [{parent.FullPath}]";
            if (Ids.Equals(parent.GetPropertyValue("ErrorOnMissingProjectReference"), "true"))
                throw new InvalidOperationException(message);
            warnings.Add(message);
            return null;
        }
        var context = contexts[parent];
        var globals = new Dictionary<string, string>(context.Globals, Ids);
        // An inner build's framework belongs to the caller. The reference may request its own.
        if (parent.GetPropertyValue("TargetFrameworks").Length > 0)
            globals.Remove("TargetFramework");
        if (context.Solution != null) MapConfiguration(globals, Solution(context.Solution), path);
        IEnumerable<string> Values(string name) => Entries(Project.GetMetadataValueEscaped(reference, name));
        var properties = Values("Properties").ToArray();
        SetProperties(globals, properties.Length > 0 ? properties :
            new[] { "SetConfiguration", "SetPlatform", "SetTargetFramework" }.SelectMany(Values), reference.Xml.Location.ToString());
        SetProperties(globals, Values("AdditionalProperties"), reference.Xml.Location.ToString());
        foreach (var name in Values("GlobalPropertiesToRemove").Concat(Values("UndefineProperties")))
            globals.Remove(ProjectCollection.Unescape(name));
        return Evaluate(path, context.Solution, globals);
    }

    private (string Name, string Version) Identity(Project project) => PackageManifest(project)?.Identity ??
        (FirstProperty(project, ["PackageId", "AssemblyName", "MSBuildProjectName"]), FirstProperty(project, ["PackageVersion", "Version"]));

    private Nuspec? PackageManifest(Project project)
    {
        var file = project.GetPropertyValue("NuspecFile");
        if (file.Length == 0) return null;
        var path = Path.GetFullPath(file, project.DirectoryPath);
        var options = project.GetProperty("NuspecProperties");
        var key = (Path: path, Properties: options == null ? "" : Project.GetPropertyValueEscaped(options));
        if (nuspecs.TryGetValue(key, out var cached)) return cached;
        try
        {
            var tokens = new Dictionary<string, string>(Ids);
            SetProperties(tokens, Entries(key.Properties).Select(ProjectCollection.Unescape), path);
            using var stream = File.OpenRead(path);
            var metadata = Manifest.ReadFrom(stream, name => tokens.GetValueOrDefault(name), false).Metadata;
            return nuspecs[key] = new(path, (metadata.Id, tokens.GetValueOrDefault("version") ?? metadata.Version.ToString()), metadata.DependencyGroups);
        }
        catch (Exception error)
        {
            throw new InvalidOperationException($"Cannot read NuGet package manifest '{path}': {error.Message}", error);
        }
    }

    private static string FirstProperty(Project project, ReadOnlySpan<string> names)
    {
        foreach (var name in names)
            if (project.GetPropertyValue(name) is { Length: > 0 } value) return value;
        return "";
    }

    private static void CheckFixedPackVersion(Project project)
    {
        if (!project.Targets.ContainsKey("GenerateNuspec")) return;
        foreach (var target in project.Targets.Values)
        {
            if (target.Condition.Length != 0 || target.BeforeTargets.Length == 0) continue;
            var fixedVersion = target.Children.OfType<ProjectPropertyGroupTaskInstance>()
                .Where(group => group.Condition.Length == 0).SelectMany(group => group.Properties)
                .LastOrDefault(p => Ids.Equals(p.Name, "PackageVersion"));
            if (fixedVersion == null || fixedVersion.Condition.Length != 0 || !NuGetVersion.TryParse(fixedVersion.Value, out _)) continue;
            if (project.ExpandString(target.BeforeTargets).Split(';', StringSplitOptions.TrimEntries).Contains("GenerateNuspec", Ids))
                throw new InvalidOperationException($"Pack target '{target.Name}' sets PackageVersion to '{fixedVersion.Value}' " +
                    $"in '{target.Location.File}'. Update the version supplied by that target.");
        }
    }

    public ScanResult Scan(string[] paths)
    {
        var selected = new Dictionary<string, List<string>>(Paths);
        var membership = new Dictionary<string, string[]>(Paths);
        foreach (var path in paths)
        {
            if (path.EndsWith(".sln", StringComparison.OrdinalIgnoreCase) || path.EndsWith(".slnx", StringComparison.OrdinalIgnoreCase))
            {
                membership[path] = EnabledProjects(path).ToArray();
                foreach (var projectPath in membership[path])
                {
                    if (!selected.TryGetValue(projectPath, out var contexts))
                        selected[projectPath] = contexts = new();
                    contexts.Add(path);
                }
            }
            else selected.TryAdd(path, new());
        }

        // Load selected paths first so references with different casing reuse their
        // producer's project identity on case-insensitive filesystems.
        var manifests = selected.Select(pair => {
            var solutions = pair.Value.ToArray();
            return (Projects: OuterBuilds(pair.Key, solutions), Solutions: solutions);
        }).ToArray();
        var namesByPath = manifests.ToDictionary(m => m.Projects[0].FullPath, m => Identity(m.Projects[0]).Name, Paths);
        var namesById = new Dictionary<string, string>(Ids);
        foreach (var group in namesByPath.GroupBy(pair => pair.Value, Ids))
        {
            if (group.Skip(1).Any())
                throw new InvalidOperationException($"Duplicate NuGet package ID '{group.Key}' in {string.Join(", ", group.Select(pair => pair.Key))}.");
            namesById[group.Key] = group.Key;
        }
        return new(manifests.Select(m => Read(m.Projects, m.Solutions, namesByPath, namesById)).ToArray(), membership, warnings);
    }

    private IEnumerable<string> EnabledProjects(string solution) =>
        Solution(solution).Configurations.Where(pair => pair.Value?.IncludeInBuild == true).Select(pair => pair.Key);

    private Package Read(Project[] outer, string[] solutions, Dictionary<string, string> namesByPath, Dictionary<string, string> namesById)
    {
        var project = outer[0];
        var path = project.FullPath;
        var dependencies = new HashSet<string>(Ids);
        var own = outer.SelectMany(Own).Select(slot => slot.Source).Distinct().ToArray();
        var references = new Dictionary<string, List<Source>>(Ids);
        var (name, version) = Identity(project);
        if (outer.Skip(1).Any(p => Identity(p) != (name, version)))
            throw new InvalidOperationException($"Package identity or version differs between solutions in '{path}'.");
        foreach (var (reference, slot) in outer.SelectMany(p => References(p)))
        {
            if (reference.ProjectPath == null) dependencies.Add(namesById.GetValueOrDefault(reference.Id, reference.Id));
            else if (namesByPath.TryGetValue(reference.ProjectPath, out var producer)) dependencies.Add(producer);
            else if (!namesById.ContainsKey(reference.Id)) dependencies.Add(reference.Id);
            if (slot == null) continue;
            if (!references.TryGetValue(reference.Id, out var sources)) references[reference.Id] = sources = new();
            sources.Add(slot.Source);
        }
        return new(path, solutions, name, version, File.ReadAllText(path, project.Xml.Encoding), project.Xml.Encoding.WebName,
            dependencies, own, references.ToDictionary(kv => kv.Key, kv => kv.Value.Distinct().ToArray(), Ids));
    }

    private static bool Inside(string directory, string path)
    {
        var relative = Path.GetRelativePath(directory, path);
        return !Path.IsPathRooted(relative) && relative != ".." && !relative.StartsWith(".." + Path.DirectorySeparatorChar);
    }

    private bool Writable(Project project, string path)
    {
        if (!Inside(root, path)) return false;
        foreach (var property in new[] { "NuGetPackageRoot", "MSBuildProjectExtensionsPath" })
        {
            var directory = project.GetPropertyValue(property);
            if (directory.Length > 0 && Inside(Path.GetFullPath(directory, project.DirectoryPath), path)) return false;
        }
        return true;
    }

    private static bool SdkDefault(ProjectProperty? property)
    {
        if (property?.Xml == null) return false;
        var sdk = Path.GetDirectoryName(typeof(Project).Assembly.Location)!;
        return Inside(sdk, property.Xml.ContainingProject.FullPath);
    }

    private Slot[] Own(Project project)
    {
        if (PackageManifest(project) is {} manifest)
            return [Blocked(project, "PackageVersion", manifest.Identity.Version, "full",
                $"update '{manifest.Path}' or its NuspecProperties", PathKey(manifest.Path))];
        var property = project.GetProperty("PackageVersion");
        if (string.IsNullOrEmpty(property?.EvaluatedValue)) property = project.GetProperty("Version");
        else if (SdkDefault(property) && property.UnevaluatedValue == "$(Version)")
            property = AtDefinition(project, property, "Version");
        if (property == null)
            return [NewProperty(project, "Version", "", "full")];
        if (!SdkDefault(property) || !Ids.Equals(property.Name, "Version"))
            return [Property(project, property, "full")];

        var prefix = AtDefinition(project, property, "VersionPrefix");
        var suffix = AtDefinition(project, property, "VersionSuffix");
        return [
            prefix == null || SdkDefault(prefix) ? NewProperty(project, "VersionPrefix", prefix?.EvaluatedValue ?? "1.0.0", "prefix") : Property(project, prefix, "prefix"),
            suffix == null ? NewProperty(project, "VersionSuffix", "", "suffix") : Property(project, suffix, "suffix"),
        ];
    }

    private Slot NewProperty(Project project, string name, string value, string part) =>
        !Writable(project, project.FullPath) ? Blocked(project, name, value, part, "project outside the writable workspace") :
        new(new(PropertyKey(project.Xml, name, project.Xml.Properties.Count(p => Ids.Equals(p.Name, name))),
            project.FullPath, name, value, part, project.Xml.Encoding.WebName),
            next => project.Xml.AddPropertyGroup().AddProperty(name, next).Condition = $"'$({name})' == ''");

    private static string PropertyKey(ProjectRootElement document, string name, int index) =>
        $"{PathKey(document.FullPath)}|{name.ToUpperInvariant()}|{index}";

    private static ProjectProperty? AtDefinition(Project project, ProjectProperty property, string name)
    {
        ProjectProperty? last = null;
        foreach (var candidate in project.AllEvaluatedProperties)
        {
            if (ReferenceEquals(candidate, property)) break;
            if (Ids.Equals(candidate.Name, name)) last = candidate;
        }
        return last;
    }

    private Slot Property(Project project, ProjectProperty property, string part)
    {
        // A property expression captures the value at its point of evaluation. A later
        // redefinition of the same name may belong to a completely different consumer.
        // Each resolved alias moves strictly backwards through MSBuild's evaluation order.
        while (PropertyAlias().Match(property.UnevaluatedValue) is { Success: true } match)
        {
            var previous = AtDefinition(project, property, match.Groups[1].Value);
            if (previous == null || previous.EvaluatedValue != property.EvaluatedValue)
                return Blocked(project, property.Name, property.EvaluatedValue, part, property.UnevaluatedValue);
            property = previous;
        }

        var xml = property.Xml;
        if (xml == null) return Blocked(project, property.Name, property.EvaluatedValue, part, "environment or global property");
        var document = xml.ContainingProject;
        var index = document.Properties.Where(p => Ids.Equals(p.Name, xml.Name)).TakeWhile(p => p != xml).Count();
        var key = PropertyKey(document, xml.Name, index);
        if (!Writable(project, document.FullPath) || property.UnevaluatedValue != property.EvaluatedValue)
            return Blocked(project, property.Name, property.EvaluatedValue, part, xml.Location.ToString(), $"{key}|{property.UnevaluatedValue}");
        return new(new(key, document.FullPath, xml.Name, property.EvaluatedValue,
            part, document.Encoding.WebName), next => xml.Value = next);
    }

    private Slot Blocked(Project project, string name, string value, string part, string origin, string? declaration = null) =>
        new(new($"{PathKey(project.FullPath)}|{PathKey(contexts[project].Solution ?? "")}|{project.GetPropertyValue("TargetFramework")}|{name}|{declaration ?? origin}",
            project.FullPath, name, value, part, project.Xml.Encoding.WebName),
            null, Problem: $"Cannot edit '{name}' in '{project.FullPath}': no single writable workspace declaration ({origin}).");

    private sealed record Reference(string Kind, string Framework, string Id, string? ProjectPath = null);

    private IEnumerable<(Reference Reference, Slot? Slot)> References(Project project, string? dependency = null)
    {
        if (dependency == null && contexts[project].Solution is {} solution)
            foreach (var path in Solution(solution).Dependencies[project.FullPath])
                yield return (new("SolutionDependency", "", Identity(PackProject(path, solution)).Name, path), null);
        // Pack consumes the outer build's nuspec. Build references still come from each active framework.
        if (PackageManifest(project) is {} manifest)
            foreach (var group in manifest.Dependencies)
                foreach (var package in group.Packages)
                {
                    if (dependency != null && !Ids.Equals(dependency, package.Id)) continue;
                    var framework = group.TargetFramework.GetShortFolderName();
                    var value = package.VersionRange.OriginalString ?? package.VersionRange.ToNormalizedString();
                    var range = RangeKind(value);
                    if (range == "pin") value = $"[{package.VersionRange.MinVersion!.ToNormalizedString()}]";
                    if (range == "minimum") value = package.VersionRange.MinVersion!.ToNormalizedString();
                    // A preceding MSBuild edit may already update the token used by this binding.
                    var key = $"{PathKey(project.FullPath)}|{PathKey(manifest.Path)}|{framework}|{package.Id}";
                    var source = new Source(key, project.FullPath, package.Id, value, "full", project.Xml.Encoding.WebName, range);
                    yield return (new("nuspec", framework, package.Id),
                        new(source, null, Problem: $"Update dependency '{package.Id}' in '{manifest.Path}' or its NuspecProperties."));
                }
        foreach (var variant in Frameworks(project))
        {
            var framework = variant.GetPropertyValue("TargetFramework");
            if (dependency == null)
                foreach (var item in variant.GetItems("ProjectReference"))
                {
                    if (Ids.Equals(item.GetMetadataValue("BuildReference"), "false") &&
                        Ids.Equals(item.GetMetadataValue("ReferenceOutputAssembly"), "false")) continue;
                    if (ReferencedProject(variant, item) is {} target)
                        yield return (new("ProjectReference", framework, Identity(target).Name, target.FullPath), null);
                }
            foreach (var (id, slot) in PackageReferences(variant, dependency))
                yield return (new("PackageReference", framework, id), slot);
        }
    }

    private IEnumerable<(string, Slot?)> PackageReferences(Project project, string? dependency)
    {
        var central = Ids.Equals(project.GetPropertyValue("ManagePackageVersionsCentrally"), "true");
        var references = dependency == null ? project.GetItems("PackageReference") :
            project.GetItemsByEvaluatedInclude(dependency).Where(item => Ids.Equals(item.ItemType, "PackageReference"));
        foreach (var item in references)
        {
            var id = item.EvaluatedInclude;
            if (central && item.GetMetadataValue("Version").Length > 0 &&
                !Ids.Equals(item.GetMetadataValue("IsImplicitlyDefined"), "true"))
            {
                yield return (id, Blocked(project, id, item.GetMetadataValue("Version"), "full",
                    "central management requires a PackageVersion item or VersionOverride"));
                continue;
            }
            var owner = item;
            var meta = central || NonCentralVersionOverrides ? item.GetMetadata("VersionOverride") : null;
            if (!string.IsNullOrEmpty(meta?.EvaluatedValue))
            {
                if (central && Ids.Equals(project.GetPropertyValue("CentralPackageVersionOverrideEnabled"), "false"))
                {
                    yield return (id, Blocked(project, id, meta.EvaluatedValue, "full", "central version overrides are disabled"));
                    continue;
                }
            }
            else if (!central || Ids.Equals(item.GetMetadataValue("IsImplicitlyDefined"), "true"))
                meta = item.GetMetadata("Version");
            else
            {
                var candidates = project.GetItemsByEvaluatedInclude(id)
                    .Where(candidate => Ids.Equals(candidate.ItemType, "PackageVersion")).Take(2).ToArray();
                if (candidates is not [var centralVersion])
                {
                    yield return (id, Blocked(project, id, "", "full", "expected one active central PackageVersion"));
                    continue;
                }
                owner = centralVersion;
                meta = owner.GetMetadata("Version");
                // NuGet projects global references into PackageVersion with Version="%(Version)".
                // A subsequent PackageVersion Update has its own metadata and remains the owner.
                if (meta?.Xml.Parent is ProjectItemElement projection && Ids.Equals(projection.Include, "@(GlobalPackageReference)") &&
                    Ids.Equals(meta.UnevaluatedValue, "%(Version)"))
                {
                    var globals = project.GetItemsByEvaluatedInclude(id)
                        .Where(candidate => Ids.Equals(candidate.ItemType, "GlobalPackageReference")).Take(2).ToArray();
                    if (globals is [var global] && global.GetMetadata("Version") is { } origin && origin.EvaluatedValue == meta.EvaluatedValue)
                        meta = origin;
                }
            }
            yield return (id, meta == null ? MissingVersion(project, owner, id) : Metadata(project, meta, id));
        }
    }

    private Slot MissingVersion(Project project, ProjectItem owner, string id)
    {
        var item = owner.Xml;
        var document = item.ContainingProject;
        // Adding metadata to a wildcard, item list or conditional declaration can pin other packages or configurations.
        if (!Writable(project, document.FullPath) || !Ids.Equals(item.Include, id) || item.Metadata.Any(m => Ids.Equals(m.Name, "Version")))
        {
            var blocked = Blocked(project, id, "", "full", item.Location.ToString(), MetadataKey(item, "Version"));
            return blocked with { Source = blocked.Source with { Range = "range" } };
        }
        return new(new(MetadataKey(item, "Version"), document.FullPath, id, "", "full", document.Encoding.WebName, "range"),
            next => item.AddMetadata("Version", next, expressAsAttribute: true));
    }

    private Slot Metadata(Project project, ProjectMetadata metadata, string id)
    {
        var raw = metadata.UnevaluatedValue.Trim();
        var value = metadata.EvaluatedValue;
        var wrapped = raw.StartsWith('[') && raw.EndsWith(']');
        var alias = PropertyAlias().Match(wrapped ? raw[1..^1] : raw);
        Slot slot;
        Slot? expression = null;
        if (alias.Success && project.GetProperty(alias.Groups[1].Value) is {} property)
        {
            slot = Property(project, property, "full");
            expression = MetadataDeclaration(project, metadata, id, raw, "expression");
        }
        else
            slot = MetadataDeclaration(project, metadata, id, value, "full", computed: raw != value);
        return slot with { Source = slot.Source with { Range = RangeKind(value), Wrapped = wrapped && alias.Success,
            Expression = expression?.Source }, Expression = expression };
    }

    private static string RangeKind(string value)
    {
        if (NuGetVersion.TryParse(value, out _)) return "minimum";
        if (!VersionRange.TryParse(value, out var range)) return "range";
        var pinned = range.IsMinInclusive && range.IsMaxInclusive && !range.IsFloating &&
            range.MinVersion != null && range.MinVersion.Equals(range.MaxVersion);
        return pinned ? "pin" : "range";
    }

    private static void CheckRetainedRange(Slot slot, NuGetVersion version, string dependency, string project)
    {
        var source = slot.Source;
        var constraint = source.Wrapped ? $"[{source.Value}]" : source.Value;
        if (string.IsNullOrWhiteSpace(constraint)) return;
        if (VersionRange.TryParse(constraint, out var range) && range.Satisfies(version) && range.Float?.Satisfies(version) != false) return;
        throw new InvalidOperationException($"Dependency '{dependency}' in '{project}' has range '{constraint}', which does not select '{version}'. " +
            (slot.Problem ?? $"Update the range in '{source.Path}' or use an exact bump."));
    }

    private Slot MetadataDeclaration(Project project, ProjectMetadata metadata, string id, string value, string part, bool computed = false)
    {
        var xml = metadata.Xml;
        var document = xml.ContainingProject;
        var key = MetadataKey(xml.Parent, xml.Name, xml);
        if (computed || !Writable(project, document.FullPath))
            return Blocked(project, id, value, part, xml.Location.ToString(), $"{key}|{metadata.UnevaluatedValue}");
        return new(new(key, document.FullPath, id, value, part, document.Encoding.WebName), next => xml.Value = next);
    }

    private string MetadataKey(ProjectElementContainer owner, string name, ProjectMetadataElement? metadata = null)
    {
        var document = owner.ContainingProject;
        if (!itemKeys.TryGetValue(document, out var keys))
        {
            // Index item declarations independently of their metadata, which an edit may add.
            keys = new();
            var counts = new Dictionary<string, int>(Ids);
            foreach (var entry in document.AllChildren.OfType<ProjectElementContainer>())
            {
                var selector = entry switch {
                    ProjectItemElement item => $"{item.ItemType}|{item.Include}|{item.Update}",
                    ProjectItemDefinitionElement definition => $"definition:{definition.ItemType}",
                    _ => null
                };
                if (selector == null) continue;
                var index = counts.GetValueOrDefault(selector);
                keys[entry] = $"{PathKey(document.FullPath)}|{selector}|{index}";
                counts[selector] = index + 1;
            }
            itemKeys.Add(document, keys);
        }
        var occurrence = owner.Children.OfType<ProjectMetadataElement>()
            .TakeWhile(m => m != metadata).Count(m => Ids.Equals(m.Name, name));
        return $"{keys[owner]}|{name.ToUpperInvariant()}|{occurrence}";
    }

    private static HashSet<string> Apply(IEnumerable<Slot> slots, Dictionary<string, Edit> edits, bool usePlannedValues)
    {
        var changed = new HashSet<string>(Paths);
        foreach (var slot in slots.DistinctBy(s => s.Source.Key))
        {
            var source = slot.Source;
            var edit = edits[source.Key];
            if (edit.Value == source.Value) continue;
            if (!usePlannedValues && edit.Before != source.Value)
                throw new InvalidOperationException($"'{source.Name}' in '{source.Path}' changed since the scan. Rescan the workspace.");
            if (slot.Write == null) throw new InvalidOperationException(slot.Problem);
            slot.Write(edit.Value);
            changed.Add(source.Path);
        }
        return changed;
    }

    // Apply the complete plan to the shared MSBuild documents in memory. Only evaluation
    // can tell whether changing an import also changes a computed version in another package.
    public EditResult Prepare(Request request)
    {
        var plan = request.Plan!;
        var goals = plan.Packages.ToDictionary(goal => goal.Path, Paths);
        void CheckMembership()
        {
            foreach (var (solution, scanned) in plan.Solutions)
            {
                var difference = EnabledProjects(solution).ToHashSet(Paths);
                difference.SymmetricExceptWith(scanned);
                if (difference.Count > 0)
                    throw new InvalidOperationException($"The enabled projects in '{solution}' changed for '{difference.First()}'. Rescan the workspace.");
            }
        }
        CheckMembership();
        var steps = request.Steps!;
        var intents = steps.ToDictionary(s => (s.Path, s.Dependency?.ToUpperInvariant()), s => s.Edits);
        var writes = new Dictionary<string, (string Owner, string Value)>();
        string Owner(string name, string? id) => id == null ? name : $"{name}'s reference to {id}";
        foreach (var step in steps)
            foreach (var (key, edit) in step.Edits)
                if (edit.Before != edit.Value) writes[key] = (Owner(goals[step.Path].Name, step.Dependency), edit.Value);
        var declarations = new HashSet<string>(Ids);
        string Desired(Source source, PlannedPackage goal, string? id)
        {
            var operation = intents.GetValueOrDefault((goal.Path, id?.ToUpperInvariant()));
            var value = operation?.GetValueOrDefault(source.Key)?.Value ?? source.Value;
            if (writes.TryGetValue(source.Key, out var write))
            {
                if (write.Value != value)
                    throw new InvalidOperationException($"MSBuild declaration '{source.Name}' in '{source.Path}' controls " +
                        $"'{write.Owner}' and '{Owner(goal.Name, id)}', which require '{write.Value}' and '{value}'.");
                declarations.Add(source.Name);
            }
            return value;
        }

        var manifests = goals.Values.SelectMany(goal => OuterBuilds(goal.Path, goal.Solutions)
            .Select(project => (Project: project, Goal: goal))).ToArray();
        var expected = new Dictionary<Project, HashSet<(Reference, string?)>>();
        HashSet<(Reference, string?)> ReferenceValues(Project project, PlannedPackage? goal)
        {
            var values = new HashSet<(Reference, string?)>();
            foreach (var (reference, slot) in References(project))
            {
                var source = slot?.Source;
                var value = source?.Value;
                var wrapped = source?.Wrapped == true;
                if (goal != null && source != null)
                {
                    value = Desired(source, goal, reference.Id);
                    if (source.Expression != null) wrapped = Desired(source.Expression, goal, reference.Id).StartsWith('[');
                }
                if (wrapped) value = $"[{value}]";
                values.Add((reference, value));
            }
            return values;
        }

        foreach (var (project, goal) in manifests)
        {
            foreach (var slot in Own(project)) Desired(slot.Source, goal, null);
            expected[project] = ReferenceValues(project, goal);
        }
        // Exercise the same binding and stale-value checks in the same order as the writer.
        // Preview reuses these documents and the resulting edits for the whole plan.
        var results = EditSteps(request);
        // A shared edit can also change PackRelease or the winning solution mapping.
        solutions.Clear();
        CheckMembership();
        foreach (var (original, goal) in manifests)
        {
            var project = PackProject(goal.Path, contexts[original].Solution);
            var (name, version) = Identity(project);
            if (name != goal.Name || version != goal.Version)
                throw new InvalidOperationException($"Editing {string.Join(", ", declarations)} changes '{goal.Name}' outside the bump plan. " +
                    $"Expected '{goal.Name}' version '{goal.Version}', evaluated '{name}' version '{version}'.");
            var actual = ReferenceValues(project, null);
            if (!expected[original].SetEquals(actual))
            {
                var (reference, _) = actual.Except(expected[original]).Concat(expected[original].Except(actual)).First();
                throw new InvalidOperationException($"The bump changes {reference.Kind} '{reference.Id}' in '{project.FullPath}' outside the bump plan. Check its conditions and shared properties.");
            }
        }
        return results;
    }

    public EditResult EditSteps(Request request)
    {
        var result = new EditResult(new(), new(Paths));
        var steps = request.Steps!;
        int end = request.StageLength ?? steps.Length;
        for (int i = 0; i < end; i++) result.Steps.Add(Edit(steps[i], request.UsePlannedValues));
        if (request.Encodings != null)
            foreach (var path in result.Steps.SelectMany(step => step.ChangedPaths).Distinct(Paths))
                result.Files[path] = Serialize(path, request.Encodings[path], request.Files![path].StartsWith('\uFEFF'));
        // Validate later writes on the same documents, after capturing exactly what this stage will commit.
        for (int i = end; i < steps.Length; i++) Edit(steps[i]);
        return result;
    }

    private StepResult Edit(EditStep request, bool usePlannedValues = false)
    {
        if (!NuGetVersion.TryParse(request.Version, out var version))
            throw new InvalidOperationException($"Invalid NuGet version '{request.Version}'.");
        var pathToEdit = request.Path;
        var outer = OuterBuilds(pathToEdit, request.Solutions);
        if (request.Dependency == null)
            foreach (var project in outer) CheckFixedPackVersion(project);
        IEnumerable<(string Framework, Slot Slot)> Active(Project p) => request.Dependency == null ?
            Own(p).Select(slot => ("", slot)) :
            References(p, request.Dependency).Where(pair => pair.Slot != null)
                .SelectMany(pair => pair.Slot!.Declarations().Select(slot => (pair.Reference.Framework, slot)));
        var variants = outer.Select(p => (Project: p, Slots: Active(p).ToArray())).ToArray();
        var slots = variants.SelectMany(variant => variant.Slots).Select(pair => pair.Slot).ToArray();
        var edits = request.Edits;
        if (!edits.Keys.ToHashSet().SetEquals(slots.Select(slot => slot.Source.Key)))
            throw new InvalidOperationException($"The version declaration for '{request.Dependency ?? Identity(outer[0]).Name}' in '{pathToEdit}' changed since the scan. Rescan the workspace.");

        if (request.Dependency != null)
            foreach (var slot in slots)
                if (slot.Source.Range == "range" && edits[slot.Source.Key].Value == slot.Source.Value)
                    CheckRetainedRange(slot, version, request.Dependency, pathToEdit);
        var changed = Apply(slots, edits, usePlannedValues);
        var result = new StepResult(changed, request.Dependency == null ? Package.IncrementBase(request.Version, version) : null);
        if (changed.Count == 0) return result;
        // Re-evaluate before exposing writes. This also catches a later assignment or a
        // condition that changes which declaration wins after the proposed edit.
        foreach (var (variant, previous) in variants)
        {
            variant.ReevaluateIfNecessary(evaluation);
            if (request.Dependency == null)
            {
                if (Identity(variant).Version != request.Version)
                    throw new InvalidOperationException($"The proposed edit does not produce version '{request.Version}' in '{pathToEdit}'.");
            }
            else
            {
                var expected = previous.Select(s => (s.Framework, s.Slot.Source.Key, edits[s.Slot.Source.Key].Value)).ToHashSet();
                if (!expected.SetEquals(Active(variant).Select(s => (s.Framework, s.Slot.Source.Key, s.Slot.Source.Value))))
                    throw new InvalidOperationException($"The proposed edit changes the binding for '{request.Dependency}' in '{pathToEdit}'.");
            }
        }
        return result;
    }

    private Change Serialize(string path, string encodingName, bool hasBom)
    {
        var document = ProjectRootElement.Open(path, projects);
        var encoding = Encoding.GetEncoding(encodingName, EncoderFallback.ExceptionFallback, DecoderFallback.ExceptionFallback);
        using var text = new DocumentWriter(encoding);
        document.Save(text);
        var xml = text.ToString();
        var content = hasBom ? "\uFEFF" + xml : xml;
        if (encoding.CodePage == Encoding.UTF8.CodePage) return new(content, null);
        try { return new(content, encoding.GetBytes(content)); }
        catch (EncoderFallbackException)
        {
            // MSBuild saves to a TextWriter and expands character references. Let the XML
            // encoder restore references where the original code page needs them.
            using var reader = new XmlTextReader(new StringReader(xml)) { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null };
            using var output = new MemoryStream();
            using (var writer = XmlWriter.Create(output, new XmlWriterSettings {
                Encoding = encoding, OmitXmlDeclaration = !xml.StartsWith("<?xml ", StringComparison.Ordinal),
                NewLineHandling = NewLineHandling.None
            })) writer.WriteNode(reader, true);
            var bytes = output.ToArray();
            return new(encoding.GetString(bytes), bytes);
        }
    }

    private sealed class DocumentWriter(Encoding encoding) : StringWriter
    {
        public override Encoding Encoding { get; } = encoding;
    }
}
