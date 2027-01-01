# PeakMatcher Global Major Rivers & Lakes Builder (v1)
# Converts public-domain Natural Earth 10m rivers & lakes GeoJSON into a tiny,
# bbox-indexed offline data/water-global.json.gz (~300-600 KB) for the top-down map.

param(
    [switch]$ForceRedownload = $false
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$rootDir = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $rootDir "data"
$rawDir  = Join-Path $env:TEMP "peakmatcher_raw_cache"
New-Item -ItemType Directory -Force -Path $dataDir, $rawDir | Out-Null

function Ensure-Download($url, $destPath, $label) {
    if (-not $ForceRedownload -and (Test-Path $destPath) -and ((Get-Item $destPath).Length -gt 1024)) {
        Write-Host ("  [cache] {0} ({1:N2} MB)" -f $label, ((Get-Item $destPath).Length / 1MB))
        return
    }
    Write-Host "  [fetch] $label"
    $wc = New-Object System.Net.WebClient
    $wc.Headers.Add("User-Agent", "PeakMatcher-WaterBuilder/1.0")
    $wc.DownloadFile($url, $destPath)
    Write-Host ("  [done]  {0} ({1:N2} MB)" -f $label, ((Get-Item $destPath).Length / 1MB))
}

$riversRaw = Join-Path $rawDir "ne_10m_rivers.geojson"
$lakesRaw  = Join-Path $rawDir "ne_10m_lakes.geojson"

Ensure-Download "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_rivers_lake_centerlines.geojson" $riversRaw "Natural Earth 10m Rivers"
Ensure-Download "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_lakes.geojson" $lakesRaw "Natural Earth 10m Lakes"

$csharp = @"
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Web.Script.Serialization;

namespace PeakMatcherWater {
    public struct Pt {
        public double Lat;
        public double Lon;
        public Pt(double lat, double lon) { Lat = lat; Lon = lon; }
    }

    public static class WaterBuilder {
        static double PtSegDist2(Pt p, Pt a, Pt b) {
            double dx = b.Lon - a.Lon;
            double dy = b.Lat - a.Lat;
            double len2 = dx * dx + dy * dy;
            if (len2 < 1e-12) {
                double ex = p.Lon - a.Lon, ey = p.Lat - a.Lat;
                return ex * ex + ey * ey;
            }
            double t = ((p.Lon - a.Lon) * dx + (p.Lat - a.Lat) * dy) / len2;
            if (t < 0) t = 0; else if (t > 1) t = 1;
            double px = a.Lon + t * dx, py = a.Lat + t * dy;
            double rx = p.Lon - px, ry = p.Lat - py;
            return rx * rx + ry * ry;
        }

        static void SimplifyRange(List<Pt> pts, int first, int last, double tol2, bool[] keep) {
            double maxD2 = 0;
            int idx = -1;
            for (int i = first + 1; i < last; i++) {
                double d2 = PtSegDist2(pts[i], pts[first], pts[last]);
                if (d2 > maxD2) { maxD2 = d2; idx = i; }
            }
            if (maxD2 > tol2 && idx > first) {
                keep[idx] = true;
                SimplifyRange(pts, first, idx, tol2, keep);
                SimplifyRange(pts, idx, last, tol2, keep);
            }
        }

        static List<Pt> Simplify(List<Pt> pts, double tolDeg) {
            if (pts.Count <= 2) return pts;
            bool[] keep = new bool[pts.Count];
            keep[0] = true;
            keep[pts.Count - 1] = true;
            SimplifyRange(pts, 0, pts.Count - 1, tolDeg * tolDeg, keep);
            var outPts = new List<Pt>();
            for (int i = 0; i < pts.Count; i++) if (keep[i]) outPts.Add(pts[i]);
            return outPts;
        }

        static List<Pt> ParseRing(ArrayList raw) {
            var pts = new List<Pt>(raw.Count);
            foreach (ArrayList pair in raw) {
                if (pair == null || pair.Count < 2) continue;
                double lon = Convert.ToDouble(pair[0]);
                double lat = Convert.ToDouble(pair[1]);
                if (lat < -62 || lat > 84 || lon < -180 || lon > 180) continue;
                pts.Add(new Pt(lat, lon));
            }
            return pts;
        }

        static string JsonEsc(string s) {
            if (string.IsNullOrEmpty(s)) return "";
            var sb = new StringBuilder(s.Length + 4);
            foreach (char c in s) {
                if (c == '\\') sb.Append("\\\\");
                else if (c == '"') sb.Append("\\\"");
                else if (c < 32) sb.Append(' ');
                else sb.Append(c);
            }
            return sb.ToString();
        }

        static void AppendFeature(StringBuilder sb, ref int count, string name, List<Pt> pts, double tolDeg, int minPts) {
            var simp = Simplify(pts, tolDeg);
            if (simp.Count < minPts) return;
            double minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
            foreach (var p in simp) {
                if (p.Lat < minLat) minLat = p.Lat;
                if (p.Lat > maxLat) maxLat = p.Lat;
                if (p.Lon < minLon) minLon = p.Lon;
                if (p.Lon > maxLon) maxLon = p.Lon;
            }
            var inv = CultureInfo.InvariantCulture;
            if (count > 0) sb.Append(',');
            count++;
            sb.Append("[\"").Append(JsonEsc(name)).Append("\",[");
            sb.Append(minLat.ToString("0.###", inv)).Append(',');
            sb.Append(minLon.ToString("0.###", inv)).Append(',');
            sb.Append(maxLat.ToString("0.###", inv)).Append(',');
            sb.Append(maxLon.ToString("0.###", inv)).Append("],[");
            for (int i = 0; i < simp.Count; i++) {
                if (i > 0) sb.Append(',');
                sb.Append(simp[i].Lat.ToString("0.###", inv)).Append(',').Append(simp[i].Lon.ToString("0.###", inv));
            }
            sb.Append("]]");
        }

        public static string Build(string riversPath, string lakesPath, string outGzPath) {
            var jss = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
            var sb = new StringBuilder(1024 * 1024);
            sb.Append("{\"schema\":\"peakmatcher-water-v1\",\"rivers\":[");

            int riverCount = 0;
            var rDoc = jss.Deserialize<Dictionary<string, object>>(File.ReadAllText(riversPath, Encoding.UTF8));
            var rFeats = (ArrayList)rDoc["features"];
            foreach (Dictionary<string, object> feat in rFeats) {
                var props = feat["properties"] as Dictionary<string, object>;
                var geom = feat["geometry"] as Dictionary<string, object>;
                if (geom == null) continue;
                string fclass = props != null && props.ContainsKey("featurecla") ? Convert.ToString(props["featurecla"]) : "";
                if (fclass == "Lake Centerline") continue;
                string name = props != null && props.ContainsKey("name") ? Convert.ToString(props["name"]).Trim() : "";
                string gtype = Convert.ToString(geom["type"]);
                var coords = geom["coordinates"] as ArrayList;
                if (coords == null) continue;

                if (gtype == "LineString") {
                    AppendFeature(sb, ref riverCount, name, ParseRing(coords), 0.009, 2);
                } else if (gtype == "MultiLineString") {
                    foreach (ArrayList line in coords) {
                        AppendFeature(sb, ref riverCount, name, ParseRing(line), 0.009, 2);
                    }
                }
            }

            sb.Append("],\"lakes\":[");
            int lakeCount = 0;
            var lDoc = jss.Deserialize<Dictionary<string, object>>(File.ReadAllText(lakesPath, Encoding.UTF8));
            var lFeats = (ArrayList)lDoc["features"];
            foreach (Dictionary<string, object> feat in lFeats) {
                var props = feat["properties"] as Dictionary<string, object>;
                var geom = feat["geometry"] as Dictionary<string, object>;
                if (geom == null) continue;
                string name = props != null && props.ContainsKey("name") ? Convert.ToString(props["name"]).Trim() : "";
                string gtype = Convert.ToString(geom["type"]);
                var coords = geom["coordinates"] as ArrayList;
                if (coords == null) continue;

                if (gtype == "Polygon" && coords.Count > 0) {
                    var outer = coords[0] as ArrayList;
                    if (outer != null) AppendFeature(sb, ref lakeCount, name, ParseRing(outer), 0.008, 4);
                } else if (gtype == "MultiPolygon") {
                    foreach (ArrayList poly in coords) {
                        if (poly != null && poly.Count > 0) {
                            var outer = poly[0] as ArrayList;
                            if (outer != null) AppendFeature(sb, ref lakeCount, name, ParseRing(outer), 0.008, 4);
                        }
                    }
                }
            }
            sb.Append("]}");

            byte[] raw = Encoding.UTF8.GetBytes(sb.ToString());
            byte[] gzBytes;
            using (var ms = new MemoryStream()) {
                using (var gz = new GZipStream(ms, CompressionLevel.Optimal, true)) gz.Write(raw, 0, raw.Length);
                gzBytes = ms.ToArray();
            }
            File.WriteAllBytes(outGzPath, gzBytes);
            return string.Format("Built water-global.json.gz: {0:N0} rivers, {1:N0} lakes | {2:N1} KB gz (raw {3:N1} KB)",
                riverCount, lakeCount, gzBytes.Length / 1024.0, raw.Length / 1024.0);
        }
    }
}
"@

Add-Type -TypeDefinition $csharp -ReferencedAssemblies "System.IO.Compression", "System.Web.Extensions"
$outPath = Join-Path $dataDir "water-global.json.gz"
$res = [PeakMatcherWater.WaterBuilder]::Build($riversRaw, $lakesRaw, $outPath)
Write-Host $res
