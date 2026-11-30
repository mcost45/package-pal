using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using Microsoft.Build.Evaluation;

namespace PackagePal;

// The evaluation API takes global properties. Project discovery must not activate
// build-only response switches such as targets, loggers or binary-log output.
internal sealed class ResponseFiles
{
    private static readonly StringComparer Paths = OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;
    private readonly Dictionary<string, Dictionary<string, string>> directories = new(Paths);
    private readonly Dictionary<string, string?> nearest = new(Paths);

    private string? DirectoryResponse(string directory)
    {
        if (nearest.TryGetValue(directory, out var cached)) return cached;
        var path = Path.Combine(directory, "Directory.Build.rsp");
        return nearest[directory] = File.Exists(path) ? path :
            Directory.GetParent(directory) is {} parent ? DirectoryResponse(parent.FullName) : null;
    }

    public Dictionary<string, string> For(string entry)
    {
        var directory = Path.GetDirectoryName(entry)!;
        if (directories.TryGetValue(directory, out var cached)) return cached;
        var properties = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var visited = new HashSet<string>(Paths);
        var sdk = Path.GetDirectoryName(typeof(Project).Assembly.Location)!;
        var sdkFile = Path.Combine(sdk, "MSBuild.rsp");
        var localFile = Path.Combine(directory, "MSBuild.rsp");
        if (File.Exists(sdkFile)) Read(sdkFile);
        if (DirectoryResponse(directory) is {} inherited) Read(inherited);
        if (!Paths.Equals(directory, sdk) && File.Exists(localFile)) Read(localFile);
        return directories[directory] = properties;

        void Read(string path)
        {
            if (!visited.Add(path)) throw new InvalidOperationException($"Repeated MSBuild response file '{path}'.");
            var prefix = Path.GetDirectoryName(path)!;
            if (!Path.EndsInDirectorySeparator(prefix)) prefix += Path.DirectorySeparatorChar;
            foreach (var line in File.ReadLines(path))
            {
                if (line.TrimStart().StartsWith('#')) continue;
                var expanded = Environment.ExpandEnvironmentVariables(line.Replace("%MSBuildThisFileDirectory%", prefix, StringComparison.OrdinalIgnoreCase));
                foreach (var token in Split(expanded, properties: false))
                {
                    var arg = token.Length > 1 && token.StartsWith('"') && token.EndsWith('"') ? token[1..^1] : token;
                    if (arg.StartsWith('@'))
                    {
                        Read(Path.GetFullPath(arg[1..].Trim('"')));
                        continue;
                    }
                    var colon = arg.IndexOf(':');
                    if (colon < 2 || !(arg[0] == '/' || arg[0] == '-')) continue;
                    var option = arg[1..colon].TrimStart('-');
                    if (!option.Equals("p", StringComparison.OrdinalIgnoreCase) && !option.Equals("property", StringComparison.OrdinalIgnoreCase)) continue;
                    foreach (var assignment in Split(arg[(colon + 1)..], properties: true))
                    {
                        var equals = assignment.IndexOf('=');
                        if (equals < 1) throw new InvalidOperationException($"Invalid MSBuild property in '{path}': '{assignment}'.");
                        properties[assignment[..equals]] = assignment[(equals + 1)..];
                    }
                }
            }
        }
    }

    // Keep quotes during argument splitting: a quoted semicolon in a property
    // value is data. MSBuild percent escapes are interpreted by project evaluation.
    private static IEnumerable<string> Split(string input, bool properties)
    {
        var token = new StringBuilder();
        var quoted = false;
        var slashes = 0;
        for (var i = 0; i < input.Length; i++)
        {
            var ch = input[i];
            if (ch == '"')
            {
                if (properties) token.Length -= (slashes + 1) / 2;
                if (slashes % 2 == 0)
                {
                    if (quoted && i + 1 < input.Length && input[i + 1] == '"')
                    {
                        token.Append('"');
                        i++;
                    }
                    quoted = !quoted;
                }
                if (!properties || slashes % 2 != 0) token.Append(ch);
            }
            else if (!quoted && (properties ? ch is ';' or ',' : char.IsWhiteSpace(ch)))
            {
                if (token.Length > 0) yield return token.ToString();
                token.Clear();
            }
            else token.Append(ch);
            slashes = ch == '\\' ? slashes + 1 : 0;
        }
        if (token.Length > 0) yield return token.ToString();
    }
}
