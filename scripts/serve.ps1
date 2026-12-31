<#
.SYNOPSIS
  Zero-dependency multithreaded local static HTTP server for PeakMatcher SPWA.
  Uses .NET TcpListener so reverse tunnels (Cloudflare / localhost.run) with
  external Host headers work cleanly without Windows HTTP.sys Host restrictions.
.EXAMPLE
  .\scripts\serve.ps1 -Port 8080
#>
param(
    [int]$Port = 8080,
    [string]$Root = ""
)

$ErrorActionPreference = 'Stop'
if (-not $Root) {
    $Root = Split-Path -Parent $PSScriptRoot
}
$Root = [System.IO.Path]::GetFullPath($Root)

$serverCs = @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

namespace PeakMatcherServer
{
    public class StaticServer
    {
        private readonly string _root;
        private readonly int _port;
        private TcpListener _listener;
        private volatile bool _running;

        private static readonly Dictionary<string, string> MimeTypes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            { ".html", "text/html; charset=utf-8" },
            { ".css", "text/css; charset=utf-8" },
            { ".js", "application/javascript; charset=utf-8" },
            { ".mjs", "application/javascript; charset=utf-8" },
            { ".json", "application/json; charset=utf-8" },
            { ".webmanifest", "application/manifest+json; charset=utf-8" },
            { ".svg", "image/svg+xml" },
            { ".png", "image/png" },
            { ".ico", "image/x-icon" },
            { ".gz", "application/octet-stream" }
        };

        public StaticServer(string root, int port)
        {
            _root = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            _port = port;
        }

        public void Run()
        {
            _listener = new TcpListener(IPAddress.Loopback, _port);
            _listener.Start();
            _running = true;
            Console.WriteLine("PeakMatcher dev server running at http://localhost:" + _port + "/");
            Console.WriteLine("Serving directory: " + _root);
            Console.WriteLine("Accepts tunnel Host headers. Press Ctrl+C to stop.");

            try
            {
                while (_running)
                {
                    TcpClient client = _listener.AcceptTcpClient();
                    ThreadPool.QueueUserWorkItem(_ => HandleClient(client));
                }
            }
            catch (SocketException) { }
            finally
            {
                Stop();
            }
        }

        public void Stop()
        {
            _running = false;
            try { _listener.Stop(); } catch { }
        }

        private void HandleClient(TcpClient client)
        {
            using (client)
            {
                try
                {
                    client.ReceiveTimeout = 10000;
                    client.SendTimeout = 30000;
                    using (NetworkStream ns = client.GetStream())
                    using (StreamReader sr = new StreamReader(ns, Encoding.ASCII, false, 4096, true))
                    {
                        string requestLine = sr.ReadLine();
                        if (string.IsNullOrEmpty(requestLine)) return;

                        // Drain HTTP headers
                        string line;
                        while (!string.IsNullOrEmpty(line = sr.ReadLine())) { }

                        string[] parts = requestLine.Split(' ');
                        if (parts.Length < 2)
                        {
                            WriteSimple(ns, 400, "Bad Request", "Bad Request");
                            return;
                        }

                        string method = parts[0].ToUpperInvariant();
                        if (method != "GET" && method != "HEAD")
                        {
                            WriteSimple(ns, 405, "Method Not Allowed", "Method Not Allowed");
                            return;
                        }

                        string target = parts[1];
                        int qIdx = target.IndexOf('?');
                        if (qIdx >= 0) target = target.Substring(0, qIdx);
                        target = Uri.UnescapeDataString(target);
                        if (target == "/" || string.IsNullOrEmpty(target)) target = "/index.html";

                        string rel = target.TrimStart('/').Replace('/', Path.DirectorySeparatorChar);
                        string fullPath = Path.GetFullPath(Path.Combine(_root, rel));

                        if (!fullPath.StartsWith(_root, StringComparison.OrdinalIgnoreCase) || !File.Exists(fullPath))
                        {
                            WriteSimple(ns, 404, "Not Found", "404 Not Found: " + target);
                            return;
                        }

                        string ext = Path.GetExtension(fullPath);
                        string mime;
                        if (!MimeTypes.TryGetValue(ext, out mime)) mime = "application/octet-stream";

                        byte[] body = File.ReadAllBytes(fullPath);
                        string header =
                            "HTTP/1.1 200 OK\r\n" +
                            "Content-Type: " + mime + "\r\n" +
                            "Content-Length: " + body.Length + "\r\n" +
                            "Cache-Control: no-cache\r\n" +
                            "Access-Control-Allow-Origin: *\r\n" +
                            "Connection: close\r\n\r\n";

                        byte[] headerBytes = Encoding.ASCII.GetBytes(header);
                        ns.Write(headerBytes, 0, headerBytes.Length);
                        if (method == "GET")
                        {
                            ns.Write(body, 0, body.Length);
                        }
                        ns.Flush();
                    }
                }
                catch { }
            }
        }

        private static void WriteSimple(NetworkStream ns, int code, string status, string text)
        {
            byte[] body = Encoding.UTF8.GetBytes(text);
            string header =
                "HTTP/1.1 " + code + " " + status + "\r\n" +
                "Content-Type: text/plain; charset=utf-8\r\n" +
                "Content-Length: " + body.Length + "\r\n" +
                "Connection: close\r\n\r\n";
            byte[] headerBytes = Encoding.ASCII.GetBytes(header);
            ns.Write(headerBytes, 0, headerBytes.Length);
            ns.Write(body, 0, body.Length);
            ns.Flush();
        }
    }
}
'@

Add-Type -TypeDefinition $serverCs -Language CSharp
$srv = New-Object PeakMatcherServer.StaticServer($Root, $Port)
$srv.Run()
