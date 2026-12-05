using System.Diagnostics;
using System.Reflection;

var appDirectory = @"D:\projects\baby-care-app";
var packageJson = Path.Combine(appDirectory, "package.json");
if (!File.Exists(packageJson))
{
    appDirectory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "projects", "baby-care-app");
}

if (!File.Exists(Path.Combine(appDirectory, "package.json")))
{
    MessageBox("找不到 baby-care-app 项目目录。请确认项目位于 D:\\projects\\baby-care-app。", "宝宝护理日历");
    return;
}

StartConsole("npm run dev", appDirectory, "宝宝护理日历 - 本地服务");
await Task.Delay(TimeSpan.FromSeconds(4));
var cloudflared = FindCloudflared();
if (cloudflared is not null)
{
    StartConsole($"\"{cloudflared}\" tunnel --url http://127.0.0.1:5173 --no-autoupdate", appDirectory, "宝宝护理日历 - Cloudflare Tunnel");
}
Process.Start(new ProcessStartInfo("http://192.168.10.200:5173/") { UseShellExecute = true });

static string? FindCloudflared()
{
    var candidates = new[]
    {
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "cloudflared", "cloudflared.exe"),
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "cloudflared", "cloudflared.exe")
    };
    return candidates.FirstOrDefault(File.Exists);
}

static void StartConsole(string command, string workingDirectory, string title)
{
    Process.Start(new ProcessStartInfo
    {
        FileName = "cmd.exe",
        Arguments = $"/k title {title} && {command}",
        WorkingDirectory = workingDirectory,
        UseShellExecute = true,
        CreateNoWindow = false
    });
}

static void MessageBox(string text, string caption)
{
    using var process = Process.Start(new ProcessStartInfo("powershell.exe", $"-NoProfile -Command \"Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show('{text.Replace("'", "''")}', '{caption}')\"") { UseShellExecute = false, CreateNoWindow = true });
    process?.WaitForExit();
}
