# PeakMatcher Full Global Hierarchical Pack Builder (v4)
# Generates complete global offline catalog (Continent -> Country -> Region/State -> Sub-region)
# covering ALL countries worldwide from GeoNames allCountries.zip + countryInfo + admin1 + admin2,
# preserving rich OSM + Wikipedia features for Devon & SW UK, and indexing ALL ~26,000 global
# 1x1 deg 30m DEM tiles (local Copernicus PMD1 + AWS Open Data Skadi) with per-tile maxElevM
# for true two-height tall-mountain sightline halo calculations (up to 300 km).

param(
    [switch]$ForceRedownload = $false
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$rootDir  = Split-Path -Parent $PSScriptRoot
$dataDir  = Join-Path $rootDir "data"
$demDir   = Join-Path $dataDir "dem"
$packsDir = Join-Path $dataDir "packs"
$rawDir   = Join-Path $env:TEMP "peakmatcher_raw_cache"

New-Item -ItemType Directory -Force -Path $dataDir, $packsDir, $rawDir | Out-Null

function Ensure-Download($url, $destPath, $label) {
    if (-not $ForceRedownload -and (Test-Path $destPath) -and ((Get-Item $destPath).Length -gt 1024)) {
        Write-Host ("  [cache] {0} ({1:N1} MB)" -f $label, ((Get-Item $destPath).Length / 1MB))
        return
    }
    Write-Host "  [fetch] $label -> $url"
    $wc = New-Object System.Net.WebClient
    $wc.Headers.Add("User-Agent", "PeakMatcher-GlobalBuilder/4.0")
    $wc.DownloadFile($url, $destPath)
    Write-Host ("  [done]  {0} ({1:N1} MB)" -f $label, ((Get-Item $destPath).Length / 1MB))
}

Write-Host "=== PeakMatcher Full Global Pack Builder (All Countries Worldwide) ==="

# 1. Fetch GeoNames global tables + allCountries.zip (~403 MB, cached locally in TEMP)
Ensure-Download "https://download.geonames.org/export/dump/countryInfo.txt"      (Join-Path $rawDir "countryInfo.txt")      "GeoNames countryInfo.txt"
Ensure-Download "https://download.geonames.org/export/dump/admin1CodesASCII.txt" (Join-Path $rawDir "admin1CodesASCII.txt") "GeoNames admin1CodesASCII.txt"
Ensure-Download "https://download.geonames.org/export/dump/admin2Codes.txt"      (Join-Path $rawDir "admin2Codes.txt")      "GeoNames admin2Codes.txt"
Ensure-Download "https://download.geonames.org/export/dump/allCountries.zip"     (Join-Path $rawDir "allCountries.zip")     "GeoNames allCountries.zip"

# 2. Fetch / cache FULL GLOBAL AWS Skadi S3 tile inventory (all ~26,000 land tiles S60..N84)
$skadiCachePath = Join-Path $rawDir "skadi_inventory_global_v2.json"
if (-not $ForceRedownload -and (Test-Path $skadiCachePath) -and ((Get-Item $skadiCachePath).Length -gt 200000)) {
    Write-Host "  [cache] AWS Skadi FULL GLOBAL S3 tile inventory"
} else {
    Write-Host "  [fetch] Listing ALL global AWS Skadi 30m DEM tiles (S60..N84)..."
    $skadiMap = @{}
    $wc = New-Object System.Net.WebClient
    $token = $null
    $pages = 0
    do {
        $url = "https://elevation-tiles-prod.s3.amazonaws.com/?list-type=2&prefix=skadi/"
        if ($token) { $url += "&continuation-token=" + [Uri]::EscapeDataString($token) }
        $xmlStr = $wc.DownloadString($url)
        [xml]$xml = $xmlStr
        $ns = New-Object System.Xml.XmlNamespaceManager($xml.NameTable)
        $ns.AddNamespace("s3", "http://s3.amazonaws.com/doc/2006-03-01/")
        foreach ($n in $xml.SelectNodes("//s3:Contents", $ns)) {
            $key = $n.Key
            if ($key -match '/([NS]\d{2}[EW]\d{3})\.hgt\.gz$') {
                $skadiMap[$Matches[1]] = [long]$n.Size
            }
        }
        $pages++
        $trunc = $xml.SelectSingleNode("//s3:IsTruncated", $ns)
        if ($trunc -and $trunc.InnerText -eq "true") {
            $token = $xml.SelectSingleNode("//s3:NextContinuationToken", $ns).InnerText
        } else {
            $token = $null
        }
    } while ($token)
    Write-Host ("  Indexed {0} global AWS Skadi 30m DEM tiles in {1} S3 pages." -f $skadiMap.Count, $pages)
    $skadiMap | ConvertTo-Json -Compress | Set-Content -Path $skadiCachePath -Encoding UTF8
}

# 3. Embedded C# Global Engine
$csharp = @"
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using System.Web.Script.Serialization;

namespace PeakMatcherWorld {
    public class Feature {
        public double Lat;
        public double Lon;
        public int Ele;
        public double Imp;
        public int Cat;
        public string Name;
        public string Sub;
        public string Alt;
        public string Wiki;
        public string Desc;
        public string Built;
        public int Height;
        public int Pop;
        public string Op;
        public bool Viewpoint;
        public string Country;
        public string Admin1;
        public string Admin2;
        public bool IsOsm;
    }

    public class CountryMeta {
        public string Code;
        public string Name;
        public string Continent;
        public long Pop;
    }

    public class SubRegionSpec {
        public string Id;
        public string Name;
        public string Desc;
        public double MinLat, MaxLat, MinLon, MaxLon;
        public string ExtraKeywords;
        public SubRegionSpec(string id, string name, string desc, double minLat, double maxLat, double minLon, double maxLon, string extraKw = "") {
            Id = id; Name = name; Desc = desc;
            MinLat = minLat; MaxLat = maxLat; MinLon = minLon; MaxLon = maxLon;
            ExtraKeywords = extraKw;
        }
    }

    public class PackNode {
        public string id;
        public string name;
        public string level; // "continent" | "country" | "region" | "subregion"
        public string code;
        public string desc;
        public string counties;
        public string keywords;
        public double[] bbox;
        public List<string> tileIds;
        public string peaksFile;
        public long peaksBytes;
        public int peaksCount;
        public int maxElev;
        public string v;
        public List<PackNode> children;
    }

    public static class WorldBuilder {
        static string TileId(int lat, int lon) {
            return (lat >= 0 ? "N" : "S") + Math.Abs(lat).ToString("D2") + (lon >= 0 ? "E" : "W") + Math.Abs(lon).ToString("D3");
        }

        static string NormName(string s) {
            if (string.IsNullOrEmpty(s)) return "";
            var sb = new StringBuilder(s.Length);
            foreach (char c in s.ToLowerInvariant()) {
                if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c > 127) sb.Append(c);
            }
            return sb.ToString();
        }

        static string Slugify(string s) {
            var sb = new StringBuilder(s.Length);
            bool prevDash = false;
            foreach (char c in s.ToLowerInvariant()) {
                if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
                    sb.Append(c); prevDash = false;
                } else if (!prevDash && sb.Length > 0) {
                    sb.Append('-'); prevDash = true;
                }
            }
            string res = sb.ToString().Trim('-');
            return string.IsNullOrEmpty(res) ? "region" : (res.Length > 36 ? res.Substring(0, 36).Trim('-') : res);
        }

        static string JsonEsc(string s) {
            if (string.IsNullOrEmpty(s)) return "";
            var sb = new StringBuilder(s.Length + 8);
            foreach (char c in s) {
                switch (c) {
                    case '\\': sb.Append("\\\\"); break;
                    case '"':  sb.Append("\\\""); break;
                    case '\r': break;
                    case '\n': sb.Append(' '); break;
                    case '\t': sb.Append(' '); break;
                    default:
                        if (c < 32) sb.Append(' ');
                        else sb.Append(c);
                        break;
                }
            }
            return sb.ToString();
        }

        static Dictionary<string, CountryMeta> LoadCountries(string path) {
            var map = new Dictionary<string, CountryMeta>(StringComparer.OrdinalIgnoreCase);
            foreach (var line in File.ReadLines(path, Encoding.UTF8)) {
                if (string.IsNullOrWhiteSpace(line) || line.StartsWith("#")) continue;
                var cols = line.Split('\t');
                if (cols.Length < 9) continue;
                string code = cols[0].Trim();
                string name = cols[4].Trim();
                string cont = cols[8].Trim();
                long pop = 0;
                long.TryParse(cols[7], out pop);
                if (code.Length == 2 && !string.IsNullOrEmpty(name)) {
                    map[code] = new CountryMeta { Code = code, Name = name, Continent = cont, Pop = pop };
                }
            }
            return map;
        }

        static Dictionary<string, string> LoadAdmin1(string path) {
            var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var line in File.ReadLines(path, Encoding.UTF8)) {
                var parts = line.Split('\t');
                if (parts.Length >= 2) map[parts[0].Trim()] = parts[1].Trim();
            }
            return map;
        }

        static string CleanAdmin2Name(string raw) {
            if (string.IsNullOrEmpty(raw)) return "";
            string s = raw.Trim();
            string[] prefixes = new[] {
                "Royal Borough of ", "London Borough of ", "Metropolitan Borough of ",
                "City and County of ", "City and Borough of ", "Borough of ",
                "District of ", "City of ", "County of ", "County Borough of ",
                "Departement de la ", "Departement de l'", "Departement du ", "Departement des ", "Departement d'",
                "Provincia de ", "Provincia di ", "Province of "
            };
            foreach (var p in prefixes) {
                if (s.StartsWith(p, StringComparison.OrdinalIgnoreCase)) {
                    s = s.Substring(p.Length).Trim();
                    break;
                }
            }
            if (s.EndsWith(" District", StringComparison.OrdinalIgnoreCase)) s = s.Substring(0, s.Length - 9).Trim();
            else if (s.EndsWith(" Borough", StringComparison.OrdinalIgnoreCase)) s = s.Substring(0, s.Length - 8).Trim();
            return s;
        }

        static Dictionary<string, string> LoadAdmin2(string path) {
            var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (!File.Exists(path)) return map;
            foreach (var line in File.ReadLines(path, Encoding.UTF8)) {
                var parts = line.Split('\t');
                if (parts.Length >= 2) {
                    string cleaned = CleanAdmin2Name(parts[1]);
                    if (!string.IsNullOrEmpty(cleaned)) map[parts[0].Trim()] = cleaned;
                }
            }
            return map;
        }

        // Preserve rich OSM + Wikipedia features for Devon & SW UK (Eddystone Lighthouse 49m, Breakwater, 2,500+ wiki descriptions)
        static List<Feature> LoadExistingRichPeaks(string peaksGzPath) {
            var list = new List<Feature>();
            if (!File.Exists(peaksGzPath)) return list;
            string json;
            using (var fs = File.OpenRead(peaksGzPath))
            using (var gz = new GZipStream(fs, CompressionMode.Decompress))
            using (var sr = new StreamReader(gz, Encoding.UTF8)) {
                json = sr.ReadToEnd();
            }
            var jss = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
            var root = jss.Deserialize<Dictionary<string, object>>(json);
            if (!root.ContainsKey("peaks")) return list;
            var arr = (System.Collections.ArrayList)root["peaks"];
            foreach (System.Collections.ArrayList item in arr) {
                if (item.Count < 6) continue;
                var f = new Feature {
                    Lat = Convert.ToDouble(item[0]),
                    Lon = Convert.ToDouble(item[1]),
                    Ele = Convert.ToInt32(item[2]),
                    Imp = Convert.ToDouble(item[3]),
                    Cat = Convert.ToInt32(item[4]),
                    Name = Convert.ToString(item[5]),
                    Country = "GB",
                    Admin1 = "",
                    IsOsm = true
                };
                if (item.Count >= 7) {
                    var m = item[6] as Dictionary<string, object>;
                    if (m != null) {
                        if (m.ContainsKey("s")) f.Sub = Convert.ToString(m["s"]);
                        if (m.ContainsKey("a")) f.Alt = Convert.ToString(m["a"]);
                        if (m.ContainsKey("w")) f.Wiki = Convert.ToString(m["w"]);
                        if (m.ContainsKey("d")) f.Desc = Convert.ToString(m["d"]);
                        if (m.ContainsKey("b")) f.Built = Convert.ToString(m["b"]);
                        if (m.ContainsKey("h")) f.Height = Convert.ToInt32(m["h"]);
                        if (m.ContainsKey("p")) f.Pop = Convert.ToInt32(m["p"]);
                        if (m.ContainsKey("o")) f.Op = Convert.ToString(m["o"]);
                        if (m.ContainsKey("v")) f.Viewpoint = true;
                    }
                }
                f.Admin1 = (f.Lat >= 51.35 && f.Lon <= -2.65) ? "WLS" : "ENG";
                list.Add(f);
            }
            return list;
        }

        // Stream-parse ALL 12M+ lines of allCountries.zip in a single fast pass (~20s)
        static Dictionary<string, List<Feature>> ParseAllCountriesZip(
            string zipPath,
            Dictionary<string, CountryMeta> countries,
            Dictionary<string, int> globalTileMaxElev
        ) {
            var byCountry = new Dictionary<string, List<Feature>>(StringComparer.OrdinalIgnoreCase);
            var inv = CultureInfo.InvariantCulture;
            long linesRead = 0;
            long kept = 0;

            // Detailed settlement threshold per country size
            var finePopCountries = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "GB", "IE", "NZ", "CH", "AT", "NO", "IS", "NP", "BT" };

            using (var zip = ZipFile.OpenRead(zipPath)) {
                var entry = zip.GetEntry("allCountries.txt");
                if (entry == null) throw new Exception("Missing allCountries.txt in " + zipPath);
                using (var sr = new StreamReader(entry.Open(), Encoding.UTF8, false, 131072)) {
                    string line;
                    while ((line = sr.ReadLine()) != null) {
                        linesRead++;
                        var cols = line.Split('\t');
                        if (cols.Length < 17) continue;

                        string fClass = cols[6];
                        if (fClass != "T" && fClass != "S" && fClass != "H" && fClass != "P") continue;
                        string fCode = cols[7];

                        string cc = cols[8].Trim();
                        if (cc.Length != 2 || !countries.ContainsKey(cc)) continue;

                        int cat = -1;
                        string sub = "";
                        int pop = 0;

                        if (fClass == "T") {
                            if (fCode == "PK" || fCode == "PKS" || fCode == "MT" || fCode == "MTS" || fCode == "VLC") {
                                cat = 0;
                                if (fCode == "VLC") sub = "volcano";
                            } else if (fCode == "HLL" || fCode == "HLLS" || fCode == "RDGE" || fCode == "SPUR" || fCode == "KNL" || fCode == "UPLD" || fCode == "MESA" || fCode == "MND" || fCode == "BUTT" || fCode == "PASS" || fCode == "GAP") {
                                cat = 1;
                                if (fCode == "RDGE" || fCode == "SPUR") sub = "ridge";
                                else if (fCode == "MESA" || fCode == "BUTT") sub = "mesa";
                                else if (fCode == "PASS" || fCode == "GAP") sub = "pass";
                            } else if (fCode == "CAPE" || fCode == "HDLD" || fCode == "PT" || fCode == "PROM" || fCode == "CLF" || fCode == "BLF" || fCode == "PEN" || fCode == "SPIT" || fCode == "CRAG") {
                                cat = 2;
                                if (fCode == "CAPE") sub = "cape";
                                else if (fCode == "CLF" || fCode == "BLF" || fCode == "CRAG") sub = "cliff";
                                else if (fCode == "PT") sub = "point";
                                else sub = "headland";
                            } else if (fCode == "ISL" || fCode == "ISLS" || fCode == "RK" || fCode == "RKS") {
                                cat = 3;
                                if (fCode == "RK" || fCode == "RKS") sub = "rock";
                            } else if (fCode == "BCH" || fCode == "BCHS") {
                                cat = 5;
                                sub = "beach";
                            }
                        } else if (fClass == "S") {
                            if (fCode == "LTHSE") { cat = 4; sub = "lighthouse"; }
                            else if (fCode == "FT") { cat = 4; sub = "fort"; }
                            else if (fCode == "CSTL") { cat = 4; sub = "castle"; }
                            else if (fCode == "BRKW") { cat = 4; sub = "breakwater"; }
                            else if (fCode == "MNMT" || fCode == "TOWR" || fCode == "OBSV") {
                                cat = 4;
                                sub = fCode == "MNMT" ? "monument" : (fCode == "TOWR" ? "tower" : "observatory");
                            }
                        } else if (fClass == "H") {
                            if (fCode == "BAY" || fCode == "BAYS" || fCode == "FJRD" || fCode == "FJRDS") {
                                cat = 5;
                                if (fCode.StartsWith("FJRD")) sub = "fjord";
                            }
                        } else if (fClass == "P") {
                            int.TryParse(cols[14], out pop);
                            int minPop = finePopCountries.Contains(cc) ? 1500 : 5000;
                            if (pop >= minPop || fCode == "PPLC" || fCode == "PPLA" || fCode == "PPLA2") {
                                cat = 6;
                                sub = pop >= 50000 ? "city" : (pop >= 10000 ? "town" : "village");
                            }
                        }
                        if (cat < 0) continue;

                        string name = cols[1].Trim();
                        if (name.Length < 2) continue;
                        if (name.IndexOf("(historical)", StringComparison.OrdinalIgnoreCase) >= 0) continue;

                        double lat, lon;
                        if (!double.TryParse(cols[4], NumberStyles.Float, inv, out lat)) continue;
                        if (!double.TryParse(cols[5], NumberStyles.Float, inv, out lon)) continue;
                        if (lat < -60.0 || lat > 84.0 || lon < -180.0 || lon > 180.0) continue;

                        int ele = 0;
                        if (!int.TryParse(cols[15], out ele) || ele < -500 || ele > 9000) {
                            if (!int.TryParse(cols[16], out ele) || ele < -500 || ele > 9000) ele = 0;
                        }
                        if (ele < 0) ele = 0;

                        // Track global max elevation per 1x1 deg tile (for tall-mountain sightline halos!)
                        string tid = TileId((int)Math.Floor(lat), (int)Math.Floor(lon));
                        int curMax;
                        if (!globalTileMaxElev.TryGetValue(tid, out curMax) || ele > curMax) {
                            globalTileMaxElev[tid] = ele;
                        }

                        string admin1 = cols[10].Trim();
                        string admin2 = cols[11].Trim();

                        double catBase = 60.0;
                        switch (cat) {
                            case 0: catBase = 115.0; break;
                            case 1: catBase = 85.0; break;
                            case 2: catBase = 135.0; break;
                            case 3: catBase = 140.0; break;
                            case 4: catBase = (sub == "lighthouse" ? 170.0 : 115.0); break;
                            case 5: catBase = 65.0; break;
                            case 6: catBase = (pop >= 50000 ? 130.0 : (pop >= 10000 ? 105.0 : 65.0)); break;
                        }
                        double popBonus = pop > 0 ? Math.Min(65.0, Math.Log10(pop) * 11.0) : 0.0;
                        double imp = Math.Round(Math.Max(10.0, catBase + ele * 0.45 + popBonus), 1);

                        List<Feature> bucket;
                        if (!byCountry.TryGetValue(cc, out bucket)) {
                            bucket = new List<Feature>();
                            byCountry[cc] = bucket;
                        }
                        bucket.Add(new Feature {
                            Lat = Math.Round(lat, 5),
                            Lon = Math.Round(lon, 5),
                            Ele = ele,
                            Imp = imp,
                            Cat = cat,
                            Name = name,
                            Sub = sub,
                            Pop = pop,
                            Country = cc,
                            Admin1 = admin1,
                            Admin2 = admin2,
                            IsOsm = false
                        });
                        kept++;
                    }
                }
            }
            Console.WriteLine(string.Format("  Parsed {0:N0} GeoNames rows -> kept {1:N0} horizon/landmark features across {2} countries.", linesRead, kept, byCountry.Count));
            return byCountry;
        }

        // Hand-crafted sub-regions for UK, Ireland, major US states & Indian Himalayan states
        static Dictionary<string, List<SubRegionSpec>> BuildSubRegionTemplates() {
            var d = new Dictionary<string, List<SubRegionSpec>>(StringComparer.OrdinalIgnoreCase);

            d["GB.ENG"] = new List<SubRegionSpec> {
                new SubRegionSpec("devon-cornwall", "Devon & Cornwall", "Plymouth, Dartmoor, Exmoor West, Bodmin Moor & Cornwall", 49.8, 51.3, -6.5, -2.95, "Devon, Cornwall, Isles of Scilly, Plymouth, Exeter, Torbay, Dartmoor, Bodmin Moor, Exmoor, South Hams, Eddystone, Truro, Penzance"),
                new SubRegionSpec("wessex-somerset", "Somerset, Dorset & Cotswolds", "Exmoor East, Mendips, Jurassic Coast, New Forest & Cotswolds", 50.4, 52.1, -2.95, -1.2, "Somerset, Dorset, Wiltshire, Gloucestershire, Bristol, Bath, Berkshire, Oxfordshire, Hampshire, Cotswolds, Exmoor, Mendip Hills, New Forest, Jurassic Coast, Salisbury, Bournemouth, Stonehenge"),
                new SubRegionSpec("southeast", "South East & London", "South Downs, North Downs, Surrey Hills, Kent & Isle of Wight", 50.5, 51.9, -1.2, 1.8, "Greater London, London, Kent, Sussex, East Sussex, West Sussex, Surrey, Hampshire, Isle of Wight, Berkshire, Buckinghamshire, Oxfordshire, Hertfordshire, Middlesex, South Downs, North Downs, Chilterns, Brighton, Dover"),
                new SubRegionSpec("east-anglia", "East Anglia", "Norfolk, Suffolk, Essex & Cambridgeshire", 51.5, 53.05, -0.2, 1.85, "Norfolk, Suffolk, Essex, Cambridgeshire, Bedfordshire, Hertfordshire, Lincolnshire South, Norfolk Broads, Norwich, Cambridge, Ipswich"),
                new SubRegionSpec("midlands", "Midlands & Peak District South", "Malvern Hills, Shropshire Hills, Peak District & Cotswolds North", 52.0, 53.35, -3.2, -0.2, "West Midlands, Warwickshire, Worcestershire, Herefordshire, Shropshire, Staffordshire, Derbyshire, Nottinghamshire, Leicestershire, Rutland, Northamptonshire, Lincolnshire, Cheshire, Peak District, Malvern Hills, Shropshire Hills, Cannock Chase, Birmingham, Derby, Nottingham, Leicester"),
                new SubRegionSpec("yorkshire", "Yorkshire Dales & Moors", "Yorkshire Dales, North York Moors, Three Peaks & Pennines", 53.35, 54.65, -2.55, 0.2, "Yorkshire, North Yorkshire, West Yorkshire, South Yorkshire, East Riding of Yorkshire, Humberside, Lincolnshire North, Yorkshire Dales, North York Moors, Peak District North, Pennines, Leeds, Sheffield, York, Whernside, Ingleborough, Pen-y-ghent"),
                new SubRegionSpec("lakes-lancs", "Lake District & Lancashire", "Scafell Pike, Helvellyn, Cumbria, Bowland & Isle of Man", 53.35, 55.2, -4.9, -2.55, "Cumbria, Cumberland, Westmorland, Lancashire, Greater Manchester, Merseyside, Cheshire, Isle of Man, Lake District, Forest of Bowland, Scafell Pike, Helvellyn, Keswick, Windermere, Manchester, Liverpool, Lancaster"),
                new SubRegionSpec("northumberland", "Northumberland & Durham", "Cheviot Hills, North Pennines & Northumberland Coast", 54.65, 55.85, -2.8, -1.0, "Northumberland, County Durham, Durham, Tyne and Wear, Cleveland, Teesside, North Pennines, Cheviot Hills, Hadrian's Wall, Newcastle, Sunderland")
            };
            d["GB.SCT"] = new List<SubRegionSpec> {
                new SubRegionSpec("southern-central", "Southern Uplands, Edinburgh & Glasgow", "Borders, Galloway Hills, Ochils, Edinburgh & Glasgow", 54.6, 56.3, -5.5, -1.9, "Scottish Borders, Dumfries and Galloway, Ayrshire, Lanarkshire, Renfrewshire, Dunbartonshire, Lothian, Midlothian, East Lothian, West Lothian, Stirling, Falkirk, Clackmannanshire, Berwickshire, Peeblesshire, Roxburghshire, Selkirkshire, Edinburgh, Glasgow, Arran, Pentland Hills"),
                new SubRegionSpec("west-highlands", "West Highlands, Ben Nevis & Glencoe", "Ben Nevis, Glencoe, Loch Lomond, Trossachs, Mull & Argyll", 56.0, 57.3, -6.8, -4.1, "Argyll, Argyll and Bute, Inverness-shire, Lochaber, Perthshire West, Stirling, Loch Lomond, Trossachs, Ben Nevis, Glencoe, Fort William, Oban, Mull, Islay, Jura"),
                new SubRegionSpec("cairngorms-east", "Cairngorms, Grampian & Aberdeen", "Ben Macdui, Cairngorms, Lochnagar, Perthshire & Fife", 56.25, 57.75, -4.1, -1.7, "Aberdeenshire, Angus, Fife, Perth and Kinross, Perthshire, Moray, Banffshire, Kincardineshire, Nairnshire, Grampian, Cairngorms, Aviemore, Aberdeen, Perth, Dundee, Ben Macdui, Lochnagar"),
                new SubRegionSpec("skye-hebrides", "Isle of Skye & Hebrides", "Cuillin Ridge, Skye, Outer Hebrides, Torridon & Wester Ross", 56.7, 58.6, -8.7, -5.1, "Isle of Skye, Skye, Western Isles, Outer Hebrides, Inner Hebrides, Ross-shire, Wester Ross, Highland, Inverness-shire, Cuillin, Torridon, Ullapool, Lewis, Harris"),
                new SubRegionSpec("north-highlands", "North Highlands, Orkney & Shetland", "Assynt, Sutherland, Caithness, Inverness, Orkney & Shetland", 57.3, 61.0, -5.5, -0.5, "Highland, Sutherland, Caithness, Ross and Cromarty, Inverness-shire, Orkney, Shetland, Assynt, Inverness, John o' Groats")
            };
            d["GB.WLS"] = new List<SubRegionSpec> {
                new SubRegionSpec("north-wales", "Eryri (Snowdonia) & North Wales", "Yr Wyddfa (Snowdon), Glyderau, Carneddau, Anglesey & Clwydian Range", 52.65, 53.5, -4.9, -2.8, "Gwynedd, Anglesey, Isle of Anglesey, Conwy, Denbighshire, Flintshire, Wrexham, Clwyd, Caernarfonshire, Merionethshire, Snowdonia, Eryri, Snowdon, Yr Wyddfa, Tryfan, Bangor, Llandudno"),
                new SubRegionSpec("mid-south-wales", "Brecon Beacons & Mid/South Wales", "Bannau Brycheiniog (Pen y Fan), Pembrokeshire, Gower & Cambrian Mtns", 51.3, 52.65, -5.5, -2.6, "Powys, Ceredigion, Cardiganshire, Pembrokeshire, Carmarthenshire, Swansea, Gower, Neath Port Talbot, Bridgend, Glamorgan, Vale of Glamorgan, Rhondda Cynon Taf, Merthyr Tydfil, Caerphilly, Cardiff, Newport, Monmouthshire, Gwent, Torfaen, Blaenau Gwent, Breconshire, Montgomeryshire, Radnorshire, Brecon Beacons, Bannau Brycheiniog, Pen y Fan, Cadair Idris")
            };
            d["GB.NIR"] = new List<SubRegionSpec> {
                new SubRegionSpec("northern-ireland", "Northern Ireland", "Mourne Mountains, Slieve Donard, Antrim Coast, Sperrins & Belfast", 54.0, 55.4, -8.3, -5.3, "County Antrim, Antrim, County Down, Down, County Armagh, Armagh, County Fermanagh, Fermanagh, County Tyrone, Tyrone, County Londonderry, County Derry, Derry, Belfast, Mourne Mountains, Slieve Donard, Sperrins, Giant's Causeway")
            };

            d["IE.M"] = new List<SubRegionSpec> {
                new SubRegionSpec("kerry-west-cork", "Kerry & West Cork", "Macgillycuddy's Reeks (Carrauntoohil), Dingle & Beara Peninsulas", 51.4, 52.6, -10.7, -9.0, "County Kerry, Kerry, County Cork, West Cork, Carrauntoohil, Killarney, Dingle, Ring of Kerry, Beara"),
                new SubRegionSpec("east-munster", "Cork, Waterford, Tipperary & Clare", "Galtee & Comeragh Mountains, Cliffs of Moher, Cork & Limerick", 51.6, 53.2, -9.5, -7.0, "County Cork, Cork, County Waterford, Waterford, County Tipperary, Tipperary, County Clare, Clare, County Limerick, Limerick, Cliffs of Moher, Galtee Mountains")
            };
            d["IE.L"] = new List<SubRegionSpec> {
                new SubRegionSpec("wicklow-dublin", "Wicklow, Dublin & East Coast", "Wicklow Mountains (Lugnaquilla), Dublin & Mourne approaches", 52.7, 54.1, -6.9, -5.9, "County Wicklow, Wicklow, County Dublin, Dublin, County Louth, Louth, County Meath, Meath, County Kildare, Kildare, Lugnaquilla, Glendalough"),
                new SubRegionSpec("midlands-southeast", "Leinster Midlands & South East", "Blackstairs Mountains, Slieve Bloom, Kilkenny & Wexford", 52.1, 53.9, -8.1, -6.2, "County Kilkenny, Kilkenny, County Wexford, Wexford, County Carlow, Carlow, County Laois, Laois, County Offaly, Offaly, County Westmeath, Westmeath, County Longford, Longford, County Kildare, County Meath")
            };
            d["IE.C"] = new List<SubRegionSpec> {
                new SubRegionSpec("galway-connemara", "Galway & Connemara", "Twelve Bens, Maumturks, Aran Islands & Galway Bay", 53.0, 53.7, -10.3, -8.0, "County Galway, Galway, County Roscommon, Roscommon, Connemara, Twelve Bens, Clifden, Aran Islands"),
                new SubRegionSpec("mayo-sligo", "Mayo, Sligo & Leitrim", "Croagh Patrick, Nephin Beg, Achill Island & Benbulbin", 53.6, 54.5, -10.3, -7.6, "County Mayo, Mayo, County Sligo, Sligo, County Leitrim, Leitrim, County Roscommon, Croagh Patrick, Achill, Benbulbin, Westport")
            };
            d["IE.U"] = new List<SubRegionSpec> {
                new SubRegionSpec("donegal-ulster", "Donegal, Cavan & Monaghan", "Errigal, Derryveagh Mountains, Slieve League & Donegal Coast", 53.7, 55.4, -8.9, -6.5, "County Donegal, Donegal, County Cavan, Cavan, County Monaghan, Monaghan, Errigal, Slieve League, Glenveagh")
            };

            d["US.CA"] = new List<SubRegionSpec> {
                new SubRegionSpec("north-shasta", "Northern California & Mt. Shasta", "Mount Shasta, Lassen, Trinity Alps, Redwood Coast & Klamath", 39.5, 42.1, -124.6, -119.9, "Mount Shasta, Lassen, Redding, Eureka, Redwood, Trinity Alps"),
                new SubRegionSpec("sierra-yosemite", "Sierra Nevada, Yosemite & Tahoe", "Mount Whitney, Yosemite, Lake Tahoe, Sequoia & Mammoth", 35.8, 39.5, -120.6, -117.0, "Yosemite, Mount Whitney, Lake Tahoe, Sierra Nevada, Sequoia, Mammoth, Fresno, Death Valley"),
                new SubRegionSpec("bay-central", "Bay Area & Central Coast", "San Francisco, Marin, Santa Cruz, Big Sur & Coast Ranges", 35.0, 39.5, -124.0, -120.5, "San Francisco, Oakland, San Jose, Monterey, Big Sur, Santa Cruz, Napa, Marin"),
                new SubRegionSpec("southern", "Southern California & Mojave", "Los Angeles, San Gabriel, San Jacinto, San Diego & Joshua Tree", 32.4, 35.8, -121.0, -114.1, "Los Angeles, San Diego, Santa Barbara, Palm Springs, Joshua Tree, San Gorgonio, Mojave")
            };
            d["US.CO"] = new List<SubRegionSpec> {
                new SubRegionSpec("front-range", "Front Range, Denver & RMNP", "Longs Peak, Pikes Peak, Rocky Mountain NP, Boulder & Colorado Springs", 38.4, 41.1, -106.0, -104.4, "Denver, Boulder, Colorado Springs, Pikes Peak, Longs Peak, Rocky Mountain National Park"),
                new SubRegionSpec("central-rockies", "Central Rockies, Aspen & Steamboat", "Mount Elbert, Maroon Bells, Vail, Breckenridge & Sawatch Range", 38.4, 41.1, -109.1, -106.0, "Aspen, Vail, Breckenridge, Mount Elbert, Leadville, Steamboat, Grand Junction, Maroon Bells"),
                new SubRegionSpec("san-juan-south", "San Juan Mountains & SW Colorado", "Telluride, Ouray, Durango, Sangre de Cristo & Great Sand Dunes", 36.9, 38.5, -109.1, -104.8, "Telluride, Durango, Ouray, Silverton, Crested Butte, Blanca Peak, San Juan"),
                new SubRegionSpec("eastern-plains", "Eastern Colorado Plains", "Fort Morgan, Sterling, Pueblo East & Pawnee", 36.9, 41.1, -104.5, -102.0, "Pueblo, La Junta, Sterling, Limon")
            };
            d["US.WA"] = new List<SubRegionSpec> {
                new SubRegionSpec("olympics-puget", "Olympic Peninsula & Puget Sound", "Mount Olympus, Seattle, Tacoma, San Juan Islands & Coast", 46.2, 49.1, -124.8, -121.9, "Seattle, Tacoma, Olympic National Park, Mount Olympus, Bellingham, San Juan Islands"),
                new SubRegionSpec("cascades", "Cascade Range (Rainier & North Cascades)", "Mount Rainier, Mount Baker, Mount Adams, St. Helens & Wenatchee", 45.5, 49.1, -122.1, -119.9, "Mount Rainier, Mount Baker, Mount St. Helens, Mount Adams, North Cascades, Leavenworth, Yakima"),
                new SubRegionSpec("eastern", "Eastern Washington & Spokane", "Spokane, Columbia Basin, Blue Mountains & Palouse", 45.5, 49.1, -120.0, -116.9, "Spokane, Tri-Cities, Walla Walla, Pullman")
            };
            d["US.OR"] = new List<SubRegionSpec> {
                new SubRegionSpec("nw-cascades", "Portland, Coast & North Cascades", "Mount Hood, Three Sisters, Columbia Gorge, Bend & Willamette", 43.7, 46.3, -124.6, -120.8, "Portland, Mount Hood, Bend, Eugene, Salem, Three Sisters, Astoria"),
                new SubRegionSpec("south-crater", "Southern Oregon & Crater Lake", "Crater Lake, Ashland, Siskiyous & Klamath", 41.9, 43.8, -124.6, -120.5, "Crater Lake, Medford, Ashland, Klamath Falls"),
                new SubRegionSpec("eastern", "Eastern Oregon & Wallowas", "Wallowa Mountains, Steens Mountain & John Day", 41.9, 46.0, -120.9, -116.4, "Wallowa, Baker City, Pendleton, Burns, Steens Mountain")
            };
            d["US.AK"] = new List<SubRegionSpec> {
                new SubRegionSpec("southeast", "Southeast Alaska & Inside Passage", "Juneau, Glacier Bay, Ketchikan, Sitka & St. Elias East", 54.5, 60.5, -141.0, -129.9, "Juneau, Ketchikan, Sitka, Skagway, Glacier Bay"),
                new SubRegionSpec("southcentral", "Southcentral, Anchorage & Kenai", "Anchorage, Chugach, Wrangell-St. Elias, Kenai & Kodiak", 56.5, 62.5, -155.0, -140.5, "Anchorage, Kenai, Seward, Valdez, Wrangell, Kodiak"),
                new SubRegionSpec("denali-interior", "Denali, Alaska Range & Fairbanks", "Denali (6,190m), Fairbanks, Brooks Range South & Yukon", 62.0, 67.0, -156.0, -140.5, "Denali, Mount McKinley, Fairbanks, Talkeetna, Alaska Range"),
                new SubRegionSpec("west-arctic", "Western Alaska, Aleutians & Arctic", "Brooks Range, Nome, Bethel, Katmai & Alaska Peninsula", 51.0, 71.5, -179.9, -154.0, "Katmai, Brooks Range, Nome, Utqiagvik, Barrow, Aleutian")
            };
            d["US.TX"] = new List<SubRegionSpec> {
                new SubRegionSpec("west-big-bend", "West Texas, Guadalupe & Big Bend", "Guadalupe Peak, Big Bend, Davis Mountains & El Paso", 28.9, 36.6, -106.7, -100.5, "El Paso, Big Bend, Guadalupe Peak, Marfa, Midland, Amarillo"),
                new SubRegionSpec("central-hill", "Central Texas & Hill Country", "Austin, San Antonio, Enchanted Rock & Balcones", 25.8, 31.6, -100.6, -97.0, "Austin, San Antonio, Hill Country, Fredericksburg, Corpus Christi"),
                new SubRegionSpec("north", "North Texas & Dallas-Fort Worth", "Dallas, Fort Worth, Wichita Falls & Red River", 31.5, 34.9, -100.6, -94.0, "Dallas, Fort Worth, Waco, Abilene"),
                new SubRegionSpec("east-gulf", "Houston, East Texas & Gulf Coast", "Houston, Galveston, Piney Woods & Beaumont", 28.5, 33.5, -97.1, -93.5, "Houston, Galveston, Beaumont, Tyler")
            };

            d["IN.39"] = new List<SubRegionSpec> {
                new SubRegionSpec("garhwal", "Garhwal Himalayas", "Nanda Devi West, Kedarnath, Badrinath, Rishikesh, Dehradun & Mussoorie", 29.5, 31.5, 77.5, 79.7, "Dehradun, Rishikesh, Mussoorie, Kedarnath, Badrinath, Gangotri, Haridwar, Tehri, Chamoli, Uttarkashi, Rudraprayag"),
                new SubRegionSpec("kumaon", "Kumaon Himalayas", "Nanda Devi, Panchachuli, Nainital, Almora & Pithoragarh", 28.7, 30.8, 79.4, 81.1, "Nainital, Almora, Pithoragarh, Nanda Devi, Ranikhet, Kausani, Bageshwar, Champawat")
            };
            d["IN.11"] = new List<SubRegionSpec> {
                new SubRegionSpec("kangra-chamba", "Kangra, Dharamshala & Chamba", "Dhauladhar Range, Triund, Dalhousie & Chamba Valley", 31.8, 33.3, 75.5, 77.1, "Dharamshala, McLeod Ganj, Kangra, Chamba, Dalhousie, Dhauladhar"),
                new SubRegionSpec("kullu-spiti", "Kullu, Manali, Lahaul & Spiti", "Rohtang, Pir Panjal, Manali, Keylong & Spiti Valley", 31.6, 33.1, 76.8, 79.0, "Manali, Kullu, Spiti, Lahaul, Kasol, Keylong, Rohtang"),
                new SubRegionSpec("shimla-kinnaur", "Shimla, Kinnaur & South HP", "Shimla, Kinnaur Kailash, Sangla, Solan & Mandi", 30.3, 32.0, 76.1, 79.1, "Shimla, Kinnaur, Kasauli, Solan, Mandi, Sangla, Chitkul")
            };
            d["IN.52"] = new List<SubRegionSpec> {
                new SubRegionSpec("leh-nubra", "Leh, Nubra & Pangong", "Stok Kangri, Khardung La, Pangong Tso & Nubra Valley", 32.5, 35.9, 77.0, 79.8, "Leh, Nubra, Pangong, Stok Kangri, Khardung La, Hanle"),
                new SubRegionSpec("kargil-zanskar", "Kargil, Suru & Zanskar", "Nun Kun Massif, Zanskar Range, Padum & Dras", 32.7, 35.6, 75.3, 77.4, "Kargil, Zanskar, Padum, Nun Kun, Dras")
            };
            d["IN.12"] = new List<SubRegionSpec> {
                new SubRegionSpec("kashmir", "Kashmir Valley & Pir Panjal", "Srinagar, Gulmarg, Pahalgam, Sonamarg & Harmukh", 33.3, 34.8, 73.7, 75.7, "Srinagar, Gulmarg, Pahalgam, Sonamarg, Kashmir"),
                new SubRegionSpec("jammu", "Jammu & Chenab Valley", "Jammu, Katra, Kishtwar, Patnitop & Bhaderwah", 32.2, 33.7, 74.0, 76.8, "Jammu, Katra, Vaishno Devi, Kishtwar, Patnitop"),
                new SubRegionSpec("ladakh-region", "Ladakh & Zanskar", "Leh, Kargil, Zanskar, Nubra & Karakoram", 32.5, 36.0, 75.3, 79.8, "Leh, Kargil, Ladakh, Zanskar, Pangong")
            };
            return d;
        }

        static byte[] WritePeaksGz(string path, string packId, string version, List<Feature> feats) {
            var inv = CultureInfo.InvariantCulture;
            var sb = new StringBuilder(feats.Count * 52 + 256);
            sb.Append("{\"schema\":\"peakmatcher-peaks-v3\",\"pack\":\"");
            sb.Append(JsonEsc(packId));
            sb.Append("\",\"v\":\"");
            sb.Append(JsonEsc(version));
            sb.Append("\",\"count\":");
            sb.Append(feats.Count);
            sb.Append(",\"peaks\":[");

            for (int i = 0; i < feats.Count; i++) {
                if (i > 0) sb.Append(',');
                var f = feats[i];
                sb.Append('[');
                sb.Append(f.Lat.ToString("0.#####", inv)).Append(',');
                sb.Append(f.Lon.ToString("0.#####", inv)).Append(',');
                sb.Append(f.Ele).Append(',');
                sb.Append(f.Imp.ToString("0.#", inv)).Append(',');
                sb.Append(f.Cat).Append(",\"");
                sb.Append(JsonEsc(f.Name)).Append('"');

                var metaParts = new List<string>();
                if (!string.IsNullOrEmpty(f.Sub)) metaParts.Add("\"s\":\"" + JsonEsc(f.Sub) + "\"");
                if (!string.IsNullOrEmpty(f.Built)) metaParts.Add("\"b\":\"" + JsonEsc(f.Built) + "\"");
                if (f.Height > 0) metaParts.Add("\"h\":" + f.Height);
                if (f.Pop > 0) metaParts.Add("\"p\":" + f.Pop);
                if (!string.IsNullOrEmpty(f.Op)) metaParts.Add("\"o\":\"" + JsonEsc(f.Op) + "\"");
                if (!string.IsNullOrEmpty(f.Alt)) metaParts.Add("\"a\":\"" + JsonEsc(f.Alt) + "\"");
                if (f.Viewpoint) metaParts.Add("\"v\":1");
                if (!string.IsNullOrEmpty(f.Wiki)) metaParts.Add("\"w\":\"" + JsonEsc(f.Wiki) + "\"");
                if (!string.IsNullOrEmpty(f.Desc)) metaParts.Add("\"d\":\"" + JsonEsc(f.Desc) + "\"");

                if (metaParts.Count > 0) sb.Append(",{").Append(string.Join(",", metaParts)).Append('}');
                sb.Append(']');
            }
            sb.Append("]}");

            byte[] raw = Encoding.UTF8.GetBytes(sb.ToString());
            using (var ms = new MemoryStream()) {
                using (var gz = new GZipStream(ms, CompressionLevel.Optimal, true)) {
                    gz.Write(raw, 0, raw.Length);
                }
                byte[] outBytes = ms.ToArray();
                File.WriteAllBytes(path, outBytes);
                return outBytes;
            }
        }

        static List<Feature> DedupePackFeatures(List<Feature> input, int maxFeatures) {
            var ordered = input.OrderByDescending(f => f.IsOsm ? 1 : 0).ThenByDescending(f => f.Imp).ToList();
            var result = new List<Feature>();
            var byNorm = new Dictionary<string, List<Feature>>();
            var lighthouses = new List<Feature>();

            foreach (var f in ordered) {
                string norm = NormName(f.Name);
                if (string.IsNullOrEmpty(norm)) continue;
                bool dup = false;
                List<Feature> bucket;
                if (byNorm.TryGetValue(norm, out bucket)) {
                    foreach (var ex in bucket) {
                        double dLat = (f.Lat - ex.Lat) * 111.32;
                        double dLon = (f.Lon - ex.Lon) * 111.32 * Math.Cos(f.Lat * Math.PI / 180.0);
                        if (dLat * dLat + dLon * dLon < 1.0) { dup = true; break; }
                    }
                }
                if (!dup && f.Sub == "lighthouse") {
                    foreach (var lh in lighthouses) {
                        double dLat = (f.Lat - lh.Lat) * 111.32;
                        double dLon = (f.Lon - lh.Lon) * 111.32 * Math.Cos(f.Lat * Math.PI / 180.0);
                        if (dLat * dLat + dLon * dLon < 0.16) { dup = true; break; }
                    }
                }
                if (dup) continue;
                if (bucket == null) { bucket = new List<Feature>(); byNorm[norm] = bucket; }
                bucket.Add(f);
                if (f.Sub == "lighthouse") lighthouses.Add(f);
                result.Add(f);
                if (result.Count >= maxFeatures) break;
            }
            return result;
        }

        static PackNode BuildLeafPack(
            string id, string name, string level, string desc, string extraKw,
            List<Feature> rawFeats,
            Dictionary<string, string> admin1Names,
            Dictionary<string, string> admin2Names,
            Dictionary<string, long> localDemSizes,
            Dictionary<string, long> skadiSizes,
            Dictionary<string, int> globalTileMaxElev,
            Dictionary<string, long[]> catalogTiles,
            string packsDir, string version,
            HashSet<string> usedPackIds,
            bool includeAdmin1InCounties
        ) {
            // Ensure globally unique pack ID
            string uniqueId = id;
            int suf = 2;
            while (!usedPackIds.Add(uniqueId)) { uniqueId = id + "-" + (suf++); }

            var feats = DedupePackFeatures(rawFeats, 6500);
            if (feats.Count == 0) return null;

            double minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
            int packMaxElev = 0;
            var tileSet = new HashSet<string>();
            var countyCounts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);

            foreach (var f in rawFeats) {
                if (includeAdmin1InCounties && !string.IsNullOrEmpty(f.Admin1) && f.Admin1 != "00") {
                    string a1Name;
                    if (admin1Names.TryGetValue(f.Country + "." + f.Admin1, out a1Name) && !string.IsNullOrEmpty(a1Name)) {
                        int c1; countyCounts.TryGetValue(a1Name, out c1); countyCounts[a1Name] = c1 + 2;
                    }
                }
                if (!string.IsNullOrEmpty(f.Admin2)) {
                    string a2Name;
                    if (admin2Names.TryGetValue(f.Country + "." + f.Admin1 + "." + f.Admin2, out a2Name) && !string.IsNullOrEmpty(a2Name)) {
                        int c2; countyCounts.TryGetValue(a2Name, out c2); countyCounts[a2Name] = c2 + 1;
                    }
                }
            }

            foreach (var f in feats) {
                if (f.Lat < minLat) minLat = f.Lat;
                if (f.Lat > maxLat) maxLat = f.Lat;
                if (f.Lon < minLon) minLon = f.Lon;
                if (f.Lon > maxLon) maxLon = f.Lon;
                if (f.Ele > packMaxElev) packMaxElev = f.Ele;
                int lf = (int)Math.Floor(f.Lat);
                int lof = (int)Math.Floor(f.Lon);
                string tid = TileId(lf, lof);
                if (localDemSizes.ContainsKey(tid) || skadiSizes.ContainsKey(tid)) {
                    tileSet.Add(tid);
                }
            }
            if (tileSet.Count == 0) return null;

            var sortedTiles = tileSet.OrderBy(t => t).ToList();
            foreach (var tid in sortedTiles) {
                int tMax = 0;
                globalTileMaxElev.TryGetValue(tid, out tMax);
                if (!catalogTiles.ContainsKey(tid)) {
                    if (localDemSizes.ContainsKey(tid)) {
                        catalogTiles[tid] = new long[] { localDemSizes[tid], 1, tMax };
                    } else if (skadiSizes.ContainsKey(tid)) {
                        catalogTiles[tid] = new long[] { skadiSizes[tid], 0, tMax };
                    }
                }
            }

            // Keep all UK/IE/US/IN counties uncapped; cap super-fragmented micro-municipalities elsewhere at top 40
            bool uncapCounties = (feats[0].Country == "GB" || feats[0].Country == "IE" || feats[0].Country == "US" || feats[0].Country == "IN");
            var countiesList = countyCounts.OrderByDescending(kv => kv.Value).Select(kv => kv.Key)
                .Take(uncapCounties ? 200 : 40).ToList();
            var countySeen = new HashSet<string>(countiesList, StringComparer.OrdinalIgnoreCase);

            var kwSet = new List<string>();
            var kwSeen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (!string.IsNullOrEmpty(extraKw)) {
                foreach (var phrase in extraKw.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries)) {
                    string p = phrase.Trim();
                    if (p.Length >= 2 && kwSeen.Add(p)) kwSet.Add(p);
                }
            }
            foreach (var f in feats.Where(x => x.Cat == 6).OrderByDescending(x => x.Pop).Take(8)) {
                if (!countySeen.Contains(f.Name) && kwSeen.Add(f.Name)) kwSet.Add(f.Name);
            }
            foreach (var f in feats.Where(x => x.Cat == 0 || x.Cat == 4).OrderByDescending(x => x.Imp).Take(6)) {
                if (!countySeen.Contains(f.Name) && kwSeen.Add(f.Name)) kwSet.Add(f.Name);
            }

            string relFile = "data/packs/" + uniqueId + ".json.gz";
            string absFile = Path.Combine(packsDir, uniqueId + ".json.gz");
            byte[] gzBytes = WritePeaksGz(absFile, uniqueId, version, feats);

            return new PackNode {
                id = uniqueId,
                name = name,
                level = level,
                desc = desc,
                counties = string.Join(", ", countiesList),
                keywords = string.Join(", ", kwSet),
                bbox = new double[] { Math.Round(minLat, 3), Math.Round(minLon, 3), Math.Round(maxLat, 3), Math.Round(maxLon, 3) },
                tileIds = sortedTiles,
                peaksFile = relFile,
                peaksBytes = gzBytes.Length,
                peaksCount = feats.Count,
                maxElev = packMaxElev,
                v = version
            };
        }

        static List<Tuple<string, string, List<Feature>>> SplitGeoBuckets(List<Feature> list, string baseName, int tileCount) {
            var buckets = new List<Tuple<string, string, List<Feature>>>();
            double minLat = list.Min(f => f.Lat), maxLat = list.Max(f => f.Lat);
            double minLon = list.Min(f => f.Lon), maxLon = list.Max(f => f.Lon);
            double midLat = (minLat + maxLat) * 0.5;
            double midLon = (minLon + maxLon) * 0.5;

            if (tileCount > 24) {
                buckets.Add(Tuple.Create("nw", "North West " + baseName, list.Where(f => f.Lat >= midLat && f.Lon < midLon).ToList()));
                buckets.Add(Tuple.Create("ne", "North East " + baseName, list.Where(f => f.Lat >= midLat && f.Lon >= midLon).ToList()));
                buckets.Add(Tuple.Create("sw", "South West " + baseName, list.Where(f => f.Lat < midLat && f.Lon < midLon).ToList()));
                buckets.Add(Tuple.Create("se", "South East " + baseName, list.Where(f => f.Lat < midLat && f.Lon >= midLon).ToList()));
            } else if ((maxLat - minLat) >= (maxLon - minLon) * 0.85) {
                buckets.Add(Tuple.Create("north", "North " + baseName, list.Where(f => f.Lat >= midLat).ToList()));
                buckets.Add(Tuple.Create("south", "South " + baseName, list.Where(f => f.Lat < midLat).ToList()));
            } else {
                buckets.Add(Tuple.Create("west", "West " + baseName, list.Where(f => f.Lon < midLon).ToList()));
                buckets.Add(Tuple.Create("east", "East " + baseName, list.Where(f => f.Lon >= midLon).ToList()));
            }
            return buckets.Where(b => b.Item3.Count > 0).ToList();
        }

        public static string Run(string rootDir, string rawDir, string skadiCachePath) {
            string dataDir = Path.Combine(rootDir, "data");
            string demDir = Path.Combine(dataDir, "dem");
            string packsDir = Path.Combine(dataDir, "packs");
            string richPeaksPath = Path.Combine(dataDir, "peaks.json.gz");
            string version = DateTime.UtcNow.ToString("yyyyMMdd-HHmm");

            foreach (var old in Directory.GetFiles(packsDir, "*.json.gz")) File.Delete(old);

            var localDemSizes = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
            if (Directory.Exists(demDir)) {
                foreach (var fp in Directory.GetFiles(demDir, "*.dem.gz")) {
                    string tid = Path.GetFileName(fp).Replace(".dem.gz", "");
                    localDemSizes[tid] = new FileInfo(fp).Length;
                }
            }

            var jss = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
            var skadiRaw = jss.Deserialize<Dictionary<string, object>>(File.ReadAllText(skadiCachePath, Encoding.UTF8));
            var skadiSizes = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
            foreach (var kv in skadiRaw) skadiSizes[kv.Key] = Convert.ToInt64(kv.Value);

            var countriesMap = LoadCountries(Path.Combine(rawDir, "countryInfo.txt"));
            var admin1Names = LoadAdmin1(Path.Combine(rawDir, "admin1CodesASCII.txt"));
            var admin2Names = LoadAdmin2(Path.Combine(rawDir, "admin2Codes.txt"));
            var richOsmPeaks = LoadExistingRichPeaks(richPeaksPath);
            Console.WriteLine(string.Format("  Loaded {0} countries, {1} Admin1, {2} Admin2, {3} rich OSM SW UK peaks.",
                countriesMap.Count, admin1Names.Count, admin2Names.Count, richOsmPeaks.Count));

            var globalTileMaxElev = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
            var byCountry = ParseAllCountriesZip(Path.Combine(rawDir, "allCountries.zip"), countriesMap, globalTileMaxElev);

            // Merge rich OSM SW UK peaks into GB
            if (richOsmPeaks.Count > 0 && byCountry.ContainsKey("GB")) {
                byCountry["GB"].AddRange(richOsmPeaks);
                foreach (var f in richOsmPeaks) {
                    string tid = TileId((int)Math.Floor(f.Lat), (int)Math.Floor(f.Lon));
                    int cur;
                    if (!globalTileMaxElev.TryGetValue(tid, out cur) || f.Ele > cur) globalTileMaxElev[tid] = f.Ele;
                }
            }

            // Index ONLY real land DEM tiles (skips ~45,000 AWS Skadi mid-ocean seafloor bathymetry tiles!):
            // Keep any tile with GeoNames land features, local Copernicus tiles, or adjacent high-mountain gap tiles (>4.5 MB next to >=800m land)
            var catalogTiles = new Dictionary<string, long[]>(StringComparer.OrdinalIgnoreCase);
            foreach (var kv in skadiSizes) {
                int tMax = 0;
                bool hasLandFeat = globalTileMaxElev.TryGetValue(kv.Key, out tMax);
                if (hasLandFeat) {
                    catalogTiles[kv.Key] = new long[] { kv.Value, 0, tMax };
                } else if (kv.Value > 4700000) {
                    // Check if adjacent to a high-elevation land tile (catches rare unpopulated glacier/ridge tiles in Tibet/Alaska)
                    int lat = (kv.Key[0] == 'S' ? -1 : 1) * int.Parse(kv.Key.Substring(1, 2));
                    int lon = (kv.Key[3] == 'W' ? -1 : 1) * int.Parse(kv.Key.Substring(4, 3));
                    bool nearMountain = false;
                    for (int dy = -1; dy <= 1 && !nearMountain; dy++) {
                        for (int dx = -1; dx <= 1 && !nearMountain; dx++) {
                            if (dy == 0 && dx == 0) continue;
                            int nElev;
                            if (globalTileMaxElev.TryGetValue(TileId(lat + dy, lon + dx), out nElev) && nElev >= 800) {
                                nearMountain = true;
                            }
                        }
                    }
                    if (nearMountain) catalogTiles[kv.Key] = new long[] { kv.Value, 0, 500 };
                }
            }
            foreach (var kv in localDemSizes) {
                int tMax = 0; globalTileMaxElev.TryGetValue(kv.Key, out tMax);
                catalogTiles[kv.Key] = new long[] { kv.Value, 1, tMax };
            }

            var templates = BuildSubRegionTemplates();
            var usedPackIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            // Countries where every real State/Province should be Level 2 (iconic federal / major destinations)
            var stateLevelCountries = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
                "GB", "IE", "US", "IN", "CA", "AU", "CN", "FR", "ES", "IT", "DE", "BR", "MX", "AR", "CL", "NO", "SE", "ZA", "NZ", "JP", "PK", "NP", "ID"
            };

            var countryAliases = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) {
                { "GB", "UK, Britain, Great Britain, England, Scotland, Wales" },
                { "US", "USA, US, America, United States of America" },
                { "IE", "Eire, Republic of Ireland" },
                { "IN", "Bharat, Himalayas" },
                { "CH", "Swiss Alps, Alps" },
                { "AT", "Austrian Alps, Alps" },
                { "FR", "French Alps, Pyrenees" },
                { "IT", "Dolomites, Italian Alps, Alps" },
                { "NP", "Everest, Annapurna, Himalayas" },
                { "CN", "Tibet, Karakoram, Himalayas" },
                { "PK", "K2, Karakoram, Himalayas" },
                { "NZ", "Southern Alps, Aotearoa" },
                { "AE", "UAE, Dubai" },
                { "KR", "South Korea" },
                { "CZ", "Czech Republic" }
            };

            var continentOrder = new[] {
                Tuple.Create("EU", "Europe"),
                Tuple.Create("NA", "North America"),
                Tuple.Create("AS", "Asia"),
                Tuple.Create("OC", "Oceania"),
                Tuple.Create("SA", "South America"),
                Tuple.Create("AF", "Africa")
            };

            var continentNodes = new Dictionary<string, PackNode>();
            foreach (var co in continentOrder) {
                continentNodes[co.Item1] = new PackNode {
                    id = "cont-" + co.Item1.ToLowerInvariant(),
                    name = co.Item2,
                    level = "continent",
                    code = co.Item1,
                    children = new List<PackNode>()
                };
            }

            int totalPacks = 0;
            long totalPeaksBytes = 0;
            long totalPeaksCount = 0;

            foreach (var kv in byCountry.OrderBy(x => countriesMap[x.Key].Name)) {
                string cc = kv.Key;
                var cm = countriesMap[cc];
                if (!continentNodes.ContainsKey(cm.Continent)) continue; // skip Antarctica etc.

                var feats = kv.Value;
                var countryTiles = new HashSet<string>();
                foreach (var f in feats) {
                    string tid = TileId((int)Math.Floor(f.Lat), (int)Math.Floor(f.Lon));
                    if (catalogTiles.ContainsKey(tid)) countryTiles.Add(tid);
                }
                if (countryTiles.Count == 0) continue;

                string cSlug = cc.ToLowerInvariant();
                string aliasKw = countryAliases.ContainsKey(cc) ? countryAliases[cc] : "";

                // Small country (<= 10 tiles): single crisp leaf pack right under Continent!
                if (countryTiles.Count <= 10 && !templates.Keys.Any(k => k.StartsWith(cc + "."))) {
                    var leaf = BuildLeafPack(cSlug, cm.Name, "country", cm.Name, aliasKw, feats, admin1Names, admin2Names, localDemSizes, skadiSizes, globalTileMaxElev, catalogTiles, packsDir, version, usedPackIds, true);
                    if (leaf != null) {
                        leaf.code = cc;
                        continentNodes[cm.Continent].children.Add(leaf);
                        totalPacks++; totalPeaksBytes += leaf.peaksBytes; totalPeaksCount += leaf.peaksCount;
                    }
                    continue;
                }

                // Reassign "00" / missing Admin1 to nearest valid Admin1 within this country
                var validA1 = feats
                    .Where(f => !string.IsNullOrEmpty(f.Admin1) && f.Admin1 != "00" && admin1Names.ContainsKey(cc + "." + f.Admin1))
                    .GroupBy(f => f.Admin1)
                    .Select(g => new { Code = g.Key, Lat = g.Average(x => x.Lat), Lon = g.Average(x => x.Lon) })
                    .ToList();
                if (validA1.Count > 0) {
                    foreach (var f in feats) {
                        if (string.IsNullOrEmpty(f.Admin1) || f.Admin1 == "00" || !admin1Names.ContainsKey(cc + "." + f.Admin1)) {
                            string bestA1 = null; double bestD2 = double.MaxValue;
                            foreach (var a in validA1) {
                                double d2 = (f.Lat - a.Lat) * (f.Lat - a.Lat) + (f.Lon - a.Lon) * (f.Lon - a.Lon);
                                if (d2 < bestD2) { bestD2 = d2; bestA1 = a.Code; }
                            }
                            if (bestA1 != null) f.Admin1 = bestA1;
                        }
                    }
                }

                var countryNode = new PackNode {
                    id = cSlug,
                    name = cm.Name,
                    level = "country",
                    code = cc,
                    keywords = aliasKw,
                    children = new List<PackNode>()
                };

                bool useStateLevel = stateLevelCountries.Contains(cc) && validA1.Count >= 2;
                if (!useStateLevel) {
                    // Clean geographic split (2 to 4 sub-regions, or up to 8 for huge non-federal countries like Russia)
                    var buckets = SplitGeoBuckets(feats, cm.Name, countryTiles.Count);
                    if (countryTiles.Count > 90) {
                        // Extra split for huge countries like Russia / Kazakhstan / Algeria / Saudi Arabia
                        var finer = new List<Tuple<string, string, List<Feature>>>();
                        foreach (var b in buckets) {
                            var bTiles = new HashSet<string>(b.Item3.Select(f => TileId((int)Math.Floor(f.Lat), (int)Math.Floor(f.Lon))).Where(t => catalogTiles.ContainsKey(t)));
                            if (bTiles.Count > 35) {
                                var subB = SplitGeoBuckets(b.Item3, b.Item2, bTiles.Count);
                                foreach (var sb in subB) finer.Add(Tuple.Create(b.Item1 + "-" + sb.Item1, sb.Item2, sb.Item3));
                            } else {
                                finer.Add(b);
                            }
                        }
                        buckets = finer;
                    }
                    foreach (var b in buckets) {
                        var leaf = BuildLeafPack(cSlug + "-" + b.Item1, b.Item2, "region", b.Item2, cm.Name, b.Item3, admin1Names, admin2Names, localDemSizes, skadiSizes, globalTileMaxElev, catalogTiles, packsDir, version, usedPackIds, true);
                        if (leaf != null) {
                            countryNode.children.Add(leaf);
                            totalPacks++; totalPeaksBytes += leaf.peaksBytes; totalPeaksCount += leaf.peaksCount;
                        }
                    }
                } else {
                    // State / Province / Nation level (and Level 3 sub-regions where large or hand-crafted!)
                    var byAdmin1 = feats.Where(f => !string.IsNullOrEmpty(f.Admin1) && f.Admin1 != "00").GroupBy(f => f.Admin1).OrderBy(g => {
                        string k = cc + "." + g.Key;
                        return admin1Names.ContainsKey(k) ? admin1Names[k] : g.Key;
                    });

                    // Countries with huge counts of tiny provinces (e.g. Japan 47, France 13, Italy 20, China 31, US 51, India 35)
                    foreach (var grp in byAdmin1) {
                        string a1Key = cc + "." + grp.Key;
                        string a1Name = admin1Names.ContainsKey(a1Key) ? admin1Names[a1Key] : grp.Key;
                        if (a1Key == "GB.ENG") a1Name = "England";
                        else if (a1Key == "GB.SCT") a1Name = "Scotland";
                        else if (a1Key == "GB.WLS") a1Name = "Wales";
                        else if (a1Key == "GB.NIR") a1Name = "Northern Ireland";

                        var a1Feats = grp.ToList();
                        string a1Slug = cSlug + "-" + Slugify(a1Name);
                        var a1Tiles = new HashSet<string>(a1Feats.Select(f => TileId((int)Math.Floor(f.Lat), (int)Math.Floor(f.Lon))).Where(t => catalogTiles.ContainsKey(t)));
                        if (a1Tiles.Count == 0) continue;

                        List<SubRegionSpec> customSubs;
                        if (templates.TryGetValue(a1Key, out customSubs)) {
                            if (customSubs.Count == 1) {
                                var sp = customSubs[0];
                                var leaf = BuildLeafPack(a1Slug, a1Name, "region", sp.Desc, sp.ExtraKeywords, a1Feats, admin1Names, admin2Names, localDemSizes, skadiSizes, globalTileMaxElev, catalogTiles, packsDir, version, usedPackIds, false);
                                if (leaf != null) { countryNode.children.Add(leaf); totalPacks++; totalPeaksBytes += leaf.peaksBytes; totalPeaksCount += leaf.peaksCount; }
                            } else {
                                var regionNode = new PackNode { id = a1Slug, name = a1Name, level = "region", children = new List<PackNode>() };
                                foreach (var sp in customSubs) {
                                    var subFeats = a1Feats.Where(f => f.Lat >= sp.MinLat && f.Lat <= sp.MaxLat && f.Lon >= sp.MinLon && f.Lon <= sp.MaxLon).ToList();
                                    var leaf = BuildLeafPack(a1Slug + "-" + sp.Id, sp.Name, "subregion", sp.Desc, sp.ExtraKeywords, subFeats, admin1Names, admin2Names, localDemSizes, skadiSizes, globalTileMaxElev, catalogTiles, packsDir, version, usedPackIds, false);
                                    if (leaf != null) { regionNode.children.Add(leaf); totalPacks++; totalPeaksBytes += leaf.peaksBytes; totalPeaksCount += leaf.peaksCount; }
                                }
                                if (regionNode.children.Count > 0) countryNode.children.Add(regionNode);
                            }
                        } else if (a1Tiles.Count <= 14) {
                            var leaf = BuildLeafPack(a1Slug, a1Name, "region", a1Name + ", " + cm.Name, a1Name, a1Feats, admin1Names, admin2Names, localDemSizes, skadiSizes, globalTileMaxElev, catalogTiles, packsDir, version, usedPackIds, false);
                            if (leaf != null) { countryNode.children.Add(leaf); totalPacks++; totalPeaksBytes += leaf.peaksBytes; totalPeaksCount += leaf.peaksCount; }
                        } else {
                            var regionNode = new PackNode { id = a1Slug, name = a1Name, level = "region", children = new List<PackNode>() };
                            var buckets = SplitGeoBuckets(a1Feats, a1Name, a1Tiles.Count);
                            foreach (var b in buckets) {
                                var leaf = BuildLeafPack(a1Slug + "-" + b.Item1, b.Item2, "subregion", b.Item2 + " (" + cm.Name + ")", a1Name, b.Item3, admin1Names, admin2Names, localDemSizes, skadiSizes, globalTileMaxElev, catalogTiles, packsDir, version, usedPackIds, false);
                                if (leaf != null) { regionNode.children.Add(leaf); totalPacks++; totalPeaksBytes += leaf.peaksBytes; totalPeaksCount += leaf.peaksCount; }
                            }
                            if (regionNode.children.Count == 1) {
                                regionNode.children[0].level = "region";
                                regionNode.children[0].name = a1Name;
                                countryNode.children.Add(regionNode.children[0]);
                            } else if (regionNode.children.Count > 1) {
                                countryNode.children.Add(regionNode);
                            }
                        }
                    }
                }

                if (countryNode.children.Count == 1) {
                    countryNode.children[0].level = "country";
                    countryNode.children[0].name = cm.Name;
                    countryNode.children[0].code = cc;
                    continentNodes[cm.Continent].children.Add(countryNode.children[0]);
                } else if (countryNode.children.Count > 1) {
                    continentNodes[cm.Continent].children.Add(countryNode);
                }
            }

            var tree = continentOrder.Select(co => continentNodes[co.Item1]).Where(n => n.children.Count > 0).ToList();

            var catalogObj = new Dictionary<string, object> {
                { "schema", "peakmatcher-catalog-v4" },
                { "generatedUtc", DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ") },
                { "v", version },
                { "skadiBaseUrl", "https://elevation-tiles-prod.s3.amazonaws.com/skadi" },
                { "localDemBaseUrl", "./data/dem" },
                { "tiles", catalogTiles },
                { "tree", tree }
            };

            string catJson = jss.Serialize(catalogObj);
            byte[] rawCat = Encoding.UTF8.GetBytes(catJson);
            string catGzPath = Path.Combine(dataDir, "catalog.json.gz");
            byte[] outCatGz;
            using (var ms = new MemoryStream()) {
                using (var gz = new GZipStream(ms, CompressionLevel.Optimal, true)) {
                    gz.Write(rawCat, 0, rawCat.Length);
                }
                outCatGz = ms.ToArray();
                File.WriteAllBytes(catGzPath, outCatGz);
            }
            // Remove older uncompressed catalog.json if present so repo stays super lean
            string oldCatPath = Path.Combine(dataDir, "catalog.json");
            if (File.Exists(oldCatPath)) File.Delete(oldCatPath);

            int countryCount = tree.Sum(c => c.children.Count);
            return string.Format(
                "GLOBAL Catalog built: {0} continents | {1} countries | {2} leaf packs | {3:N0} features ({4:N2} MB gz) | {5:N0} global 30m DEM tiles | catalog.json.gz {6:N1} KB (raw {7:N1} KB)",
                tree.Count, countryCount, totalPacks, totalPeaksCount, totalPeaksBytes / 1048576.0,
                catalogTiles.Count, outCatGz.Length / 1024.0, rawCat.Length / 1024.0
            );
        }
    }
}
"@

Add-Type -TypeDefinition $csharp -ReferencedAssemblies "System.IO.Compression", "System.IO.Compression.FileSystem", "System.Web.Extensions"
$summary = [PeakMatcherWorld.WorldBuilder]::Run($rootDir, $rawDir, $skadiCachePath)
Write-Host ""
Write-Host "=== Full Global Pack Build Complete ==="
Write-Host $summary
