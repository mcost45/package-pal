using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.Json;
using Microsoft.Build.Utilities;

namespace PackagePal;

public sealed class WorkspaceTask : Task
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public override bool Execute()
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        // Release the workspace directory between requests so it can be moved or deleted on Windows.
        var idleDirectory = Path.GetDirectoryName(typeof(WorkspaceTask).Assembly.Location)!;
        Environment.CurrentDirectory = idleDirectory;
        while (Console.ReadLine() is { } line)
        {
            string response;
            try
            {
                var request = JsonSerializer.Deserialize<Request>(line, Json) ?? throw new JsonException("Expected a workspace request.");
                Environment.CurrentDirectory = request.Root;
                response = JsonSerializer.Serialize(new { result = Handle(request) }, Json);
            }
            catch (Exception error)
            {
                response = JsonSerializer.Serialize(new { error = error.Message }, Json);
            }
            finally
            {
                Environment.CurrentDirectory = idleDirectory;
            }
            Console.WriteLine(response);
        }
        return true;
    }

    private static object? Handle(Request request)
    {
        if (request.Bytes != null) return Encoding.GetEncoding(request.Encoding!).GetString(request.Bytes);
        using var workspace = new Workspace(request.Root, request.Files);
        if (request.Plan != null) return workspace.Prepare(request);
        if (request.Paths != null) return workspace.Scan(request.Paths);
        return workspace.EditSteps(request);
    }
}

internal sealed record Request(string Root, string[]? Paths, Dictionary<string, string>? Files,
    EditStep[]? Steps, Dictionary<string, string>? Encodings,
    WorkspacePlan? Plan, int? StageLength, bool UsePlannedValues, string? Encoding, byte[]? Bytes);
