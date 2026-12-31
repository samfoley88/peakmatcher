# PeakMatcher Global Hierarchical Pack Builder
# Generates 3-level offline catalog (Country -> Nation/State/Province -> Sub-region)
# for United Kingdom, Ireland, India, and United States.
#
# - Elevation DEM: Keeps local Copernicus PMD1 30m tiles (data/dem/*.dem.gz) where present,
#   and indexes exact AWS Open Data Skadi 30m (.hgt.gz, CORS=*) tile sizes for all other 1x1 deg tiles.
# - Named Features: Parses GeoNames country dumps (GB, IE, IN, US) + merges rich OSM/Wikipedia
#   features from data/peaks.json.gz where present, partitioned into compact per-pack .json.gz files.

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

# Helper: download with cache
function Ensure-Download($url, $destPath, $label) {
    if (-not $ForceRedownload -and (Test-Path $destPath) -and ((Get-Item $destPath).Length -gt 1024)) {
        Write-Host "  [cache] $label"
        return
    }
    Write-Host "  [fetch] $label -> $url"
    $wc = New-Object System.Net.WebClient
    $wc.Headers.Add("User-Agent", "PeakMatcher-GlobalBuilder/2.0")
    $wc.DownloadFile($url, $destPath)
}

Write-Host "=== PeakMatcher Global Pack Builder (UK, Ireland, India, US) ==="

# 1. Fetch GeoNames admin1CodesASCII + admin2Codes + country dumps
Ensure-Download "https://download.geonames.org/export/dump/admin1CodesASCII.txt" (Join-Path $rawDir "admin1CodesASCII.txt") "GeoNames admin1CodesASCII.txt"
Ensure-Download "https://download.geonames.org/export/dump/admin2Codes.txt" (Join-Path $rawDir "admin2Codes.txt") "GeoNames admin2Codes.txt"
foreach ($cc in @("GB", "IE", "IN", "US")) {
    Ensure-Download "https://download.geonames.org/export/dump/$cc.zip" (Join-Path $rawDir "geonames_$cc.zip") "GeoNames $cc.zip"
}

# 2. Fetch / cache AWS Skadi S3 tile inventory (exact byte sizes for N06..N71)
$skadiCachePath = Join-Path $rawDir "skadi_inventory_v1.json"
if (-not $ForceRedownload -and (Test-Path $skadiCachePath) -and ((Get-Item $skadiCachePath).Length -gt 10000)) {
    Write-Host "  [cache] AWS Skadi global S3 tile inventory"
} else {
    Write-Host "  [fetch] Listing AWS Skadi S3 tile sizes (N06..N71)..."
    $skadiMap = @{}
    $wc = New-Object System.Net.WebClient
    # Latitude bands covering India (6..37N), US (18..71N), UK & Ireland (49..61N)
    $latBands = (6..71)
    foreach ($lat in $latBands) {
        $band = "N{0:D2}" -f $lat
        $token = $null
        do {
            $url = "https://elevation-tiles-prod.s3.amazonaws.com/?list-type=2&prefix=skadi/$band/"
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
            $trunc = $xml.SelectSingleNode("//s3:IsTruncated", $ns)
            if ($trunc -and $trunc.InnerText -eq "true") {
                $token = $xml.SelectSingleNode("//s3:NextContinuationToken", $ns).InnerText
            } else {
                $token = $null
            }
        } while ($token)
    }
    Write-Host ("  Indexed {0} AWS Skadi 30m DEM tiles." -f $skadiMap.Count)
    $skadiMap | ConvertTo-Json -Compress | Set-Content -Path $skadiCachePath -Encoding UTF8
}

# 3. Compile embedded C# pack engine (fast parsing, hierarchy grouping, deduplication & gzip output)
$csharp = @"
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using System.Web.Script.Serialization;

namespace PeakMatcherGlobal {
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
        public string level; // "country" | "region" | "subregion"
        public string code;
        public string desc;
        public string counties;
        public string keywords;
        public double[] bbox;
        public List<string> tileIds;
        public string peaksFile;
        public long peaksBytes;
        public int peaksCount;
        public string v;
        public List<PackNode> children;
    }

    public static class Builder {
        static string TileId(int lat, int lon) {
            return (lat >= 0 ? "N" : "S") + Math.Abs(lat).ToString("D2") + (lon >= 0 ? "E" : "W") + Math.Abs(lon).ToString("D3");
        }

        static string NormName(string s) {
            if (string.IsNullOrEmpty(s)) return "";
            var sb = new StringBuilder(s.Length);
            foreach (char c in s.ToLowerInvariant()) {
                if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) sb.Append(c);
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
            return sb.ToString().Trim('-');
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
                "District of ", "City of ", "County of ", "County Borough of "
            };
            foreach (var p in prefixes) {
                if (s.StartsWith(p, StringComparison.OrdinalIgnoreCase)) {
                    s = s.Substring(p.Length).Trim();
                    break;
                }
            }
            if (s.EndsWith(" District", StringComparison.OrdinalIgnoreCase)) {
                s = s.Substring(0, s.Length - 9).Trim();
            } else if (s.EndsWith(" Borough", StringComparison.OrdinalIgnoreCase)) {
                s = s.Substring(0, s.Length - 8).Trim();
            }
            return s;
        }

        static Dictionary<string, string> LoadAdmin2(string path) {
            var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (!File.Exists(path)) return map;
            foreach (var line in File.ReadLines(path, Encoding.UTF8)) {
                if (!(line.StartsWith("GB.") || line.StartsWith("IE.") || line.StartsWith("IN.") || line.StartsWith("US."))) continue;
                var parts = line.Split('\t');
                if (parts.Length >= 2) {
                    string cleaned = CleanAdmin2Name(parts[1]);
                    if (!string.IsNullOrEmpty(cleaned)) map[parts[0].Trim()] = cleaned;
                }
            }
            return map;
        }

        // Load existing rich OSM+Wikipedia Devon/SW UK dataset so we preserve 100% of local detail (Eddystone Lighthouse 49m, Breakwater, Wikipedia blurbs)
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
                    Admin1 = "", // assigned by position below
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
                // Classify rich SW UK features into Wales (WLS) vs England (ENG)
                f.Admin1 = (f.Lat >= 51.35 && f.Lon <= -2.65) ? "WLS" : "ENG";
                list.Add(f);
            }
            return list;
        }

        static List<Feature> ParseGeoNamesZip(string zipPath, string countryCode, int minPopSettlement) {
            var list = new List<Feature>();
            var inv = CultureInfo.InvariantCulture;
            using (var zip = ZipFile.OpenRead(zipPath)) {
                var entry = zip.GetEntry(countryCode + ".txt");
                if (entry == null) throw new Exception("Missing " + countryCode + ".txt in " + zipPath);
                using (var sr = new StreamReader(entry.Open(), Encoding.UTF8)) {
                    string line;
                    while ((line = sr.ReadLine()) != null) {
                        var cols = line.Split('\t');
                        if (cols.Length < 17) continue;
                        string fClass = cols[6];
                        string fCode = cols[7];
                        if (fClass != "T" && fClass != "S" && fClass != "H" && fClass != "P") continue;

                        int cat = -1;
                        string sub = "";
                        int pop = 0;

                        if (fClass == "T") {
                            if (fCode == "PK" || fCode == "PKS" || fCode == "MT" || fCode == "MTS" || fCode == "VLC") {
                                cat = 0;
                                if (fCode == "VLC") sub = "volcano";
                            } else if (fCode == "HLL" || fCode == "HLLS" || fCode == "RDGE" || fCode == "SPUR" || fCode == "KNL" || fCode == "UPLD" || fCode == "MESA" || fCode == "MND" || fCode == "BUTT") {
                                cat = 1;
                                if (fCode == "RDGE" || fCode == "SPUR") sub = "ridge";
                                else if (fCode == "MESA" || fCode == "BUTT") sub = "mesa";
                            } else if (fCode == "CAPE" || fCode == "HDLD" || fCode == "PT" || fCode == "PROM" || fCode == "CLF" || fCode == "BLF" || fCode == "PEN" || fCode == "SPIT" || fCode == "CRAG") {
                                cat = 2;
                                if (fCode == "CAPE") sub = "cape";
                                else if (fCode == "CLF" || fCode == "BLF" || fCode == "CRAG") sub = "cliff";
                                else if (fCode == "PT") sub = "point";
                                else sub = "headland";
                            } else if (fCode == "ISL" || fCode == "ISLS") {
                                cat = 3;
                            }
                        } else if (fClass == "S") {
                            if (fCode == "LTHSE") { cat = 4; sub = "lighthouse"; }
                            else if (fCode == "FT") { cat = 4; sub = "fort"; }
                            else if (fCode == "CSTL") { cat = 4; sub = "castle"; }
                            else if (fCode == "BRKW") { cat = 4; sub = "breakwater"; }
                            else if (fCode == "MNMT" || fCode == "TOWR" || fCode == "OBSV") { cat = 4; sub = fCode == "MNMT" ? "monument" : (fCode == "TOWR" ? "tower" : "observatory"); }
                        } else if (fClass == "H") {
                            if (fCode == "BAY" || fCode == "BAYS") { cat = 5; }
                        } else if (fClass == "P") {
                            int.TryParse(cols[14], out pop);
                            if (pop >= minPopSettlement || fCode == "PPLC" || fCode == "PPLA" || fCode == "PPLA2") {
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
                        if (lat < 5.0 || lat > 72.0) continue; // safety bounds

                        int ele = 0;
                        if (!int.TryParse(cols[15], out ele) || ele < -500 || ele > 9000) {
                            // Column 16 is GeoNames DEM elevation (SRTM3/ASTER) in metres!
                            if (!int.TryParse(cols[16], out ele) || ele < -500 || ele > 9000) ele = 0;
                        }
                        if (ele < 0) ele = 0;

                        string admin1 = cols[10].Trim();
                        string admin2 = cols[11].Trim();
                        if (string.IsNullOrEmpty(admin1)) continue;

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

                        list.Add(new Feature {
                            Lat = Math.Round(lat, 5),
                            Lon = Math.Round(lon, 5),
                            Ele = ele,
                            Imp = imp,
                            Cat = cat,
                            Name = name,
                            Sub = sub,
                            Pop = pop,
                            Country = countryCode,
                            Admin1 = admin1,
                            Admin2 = admin2,
                            IsOsm = false
                        });
                    }
                }
            }
            return list;
        }

        // Hand-crafted named sub-regions for UK, Ireland, major US states, and major India states
        static Dictionary<string, List<SubRegionSpec>> BuildSubRegionTemplates() {
            var d = new Dictionary<string, List<SubRegionSpec>>(StringComparer.OrdinalIgnoreCase);

            // --- UNITED KINGDOM (complete ceremonial & historic counties + National Parks in ExtraKeywords) ---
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

            // --- IRELAND (all 26 counties explicitly searchable) ---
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

            // --- UNITED STATES (Iconic mountain & large states) ---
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

            // --- INDIA (Himalayan & iconic mountain states) ---
            d["IN.39"] = new List<SubRegionSpec> { // Uttarakhand
                new SubRegionSpec("garhwal", "Garhwal Himalayas", "Nanda Devi West, Kedarnath, Badrinath, Rishikesh, Dehradun & Mussoorie", 29.5, 31.5, 77.5, 79.7, "Dehradun, Rishikesh, Mussoorie, Kedarnath, Badrinath, Gangotri, Haridwar, Tehri, Chamoli, Uttarkashi, Rudraprayag"),
                new SubRegionSpec("kumaon", "Kumaon Himalayas", "Nanda Devi, Panchachuli, Nainital, Almora & Pithoragarh", 28.7, 30.8, 79.4, 81.1, "Nainital, Almora, Pithoragarh, Nanda Devi, Ranikhet, Kausani, Bageshwar, Champawat")
            };
            d["IN.11"] = new List<SubRegionSpec> { // Himachal Pradesh
                new SubRegionSpec("kangra-chamba", "Kangra, Dharamshala & Chamba", "Dhauladhar Range, Triund, Dalhousie & Chamba Valley", 31.8, 33.3, 75.5, 77.1, "Dharamshala, McLeod Ganj, Kangra, Chamba, Dalhousie, Dhauladhar"),
                new SubRegionSpec("kullu-spiti", "Kullu, Manali, Lahaul & Spiti", "Rohtang, Pir Panjal, Manali, Keylong & Spiti Valley", 31.6, 33.1, 76.8, 79.0, "Manali, Kullu, Spiti, Lahaul, Kasol, Keylong, Rohtang"),
                new SubRegionSpec("shimla-kinnaur", "Shimla, Kinnaur & South HP", "Shimla, Kinnaur Kailash, Sangla, Solan & Mandi", 30.3, 32.0, 76.1, 79.1, "Shimla, Kinnaur, Kasauli, Solan, Mandi, Sangla, Chitkul")
            };
            d["IN.52"] = new List<SubRegionSpec> { // Ladakh
                new SubRegionSpec("leh-nubra", "Leh, Nubra & Pangong", "Stok Kangri, Khardung La, Pangong Tso & Nubra Valley", 32.5, 35.9, 77.0, 79.8, "Leh, Nubra, Pangong, Stok Kangri, Khardung La, Hanle"),
                new SubRegionSpec("kargil-zanskar", "Kargil, Suru & Zanskar", "Nun Kun Massif, Zanskar Range, Padum & Dras", 32.7, 35.6, 75.3, 77.4, "Kargil, Zanskar, Padum, Nun Kun, Dras")
            };
            d["IN.12"] = new List<SubRegionSpec> { // Jammu & Kashmir
                new SubRegionSpec("kashmir", "Kashmir Valley & Pir Panjal", "Srinagar, Gulmarg, Pahalgam, Sonamarg & Harmukh", 33.3, 34.8, 73.7, 75.7, "Srinagar, Gulmarg, Pahalgam, Sonamarg, Kashmir"),
                new SubRegionSpec("jammu", "Jammu & Chenab Valley", "Jammu, Katra, Kishtwar, Patnitop & Bhaderwah", 32.2, 33.7, 74.0, 76.8, "Jammu, Katra, Vaishno Devi, Kishtwar, Patnitop"),
                new SubRegionSpec("ladakh-region", "Ladakh & Zanskar", "Leh, Kargil, Zanskar, Nubra & Karakoram", 32.5, 36.0, 75.3, 79.8, "Leh, Kargil, Ladakh, Zanskar, Pangong")
            };
            return d;
        }

        static byte[] WritePeaksGz(string path, string packId, string version, List<Feature> feats) {
            var inv = CultureInfo.InvariantCulture;
            var sb = new StringBuilder(feats.Count * 56 + 256);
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

                if (metaParts.Count > 0) {
                    sb.Append(",{").Append(string.Join(",", metaParts)).Append('}');
                }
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

        // Deduplicate OSM + GeoNames features inside a pack (preferring OSM/Wikipedia records)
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
                        if (dLat * dLat + dLon * dLon < 1.0) { // within 1 km same name
                            dup = true; break;
                        }
                    }
                }
                if (!dup && f.Sub == "lighthouse") {
                    foreach (var lh in lighthouses) {
                        double dLat = (f.Lat - lh.Lat) * 111.32;
                        double dLon = (f.Lon - lh.Lon) * 111.32 * Math.Cos(f.Lat * Math.PI / 180.0);
                        if (dLat * dLat + dLon * dLon < 0.16) { // within 400m collapse lighthouse aliases
                            dup = true; break;
                        }
                    }
                }
                if (dup) continue;
                if (bucket == null) {
                    bucket = new List<Feature>();
                    byNorm[norm] = bucket;
                }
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
            Dictionary<string, string> admin2Names,
            Dictionary<string, long> localDemSizes,
            Dictionary<string, long> skadiSizes,
            Dictionary<string, long[]> catalogTiles,
            string packsDir, string version
        ) {
            // Keep rich OSM features + top GeoNames features (capped cleanly at 9,000 per leaf pack so every pack stays fast & tiny)
            var feats = DedupePackFeatures(rawFeats, 9000);
            if (feats.Count == 0) return null;

            double minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
            var tileSet = new HashSet<string>();
            var countyCounts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);

            foreach (var f in rawFeats) {
                if (!string.IsNullOrEmpty(f.Admin2)) {
                    string a2Key = f.Country + "." + f.Admin1 + "." + f.Admin2;
                    string a2Name;
                    if (admin2Names.TryGetValue(a2Key, out a2Name) && !string.IsNullOrEmpty(a2Name)) {
                        int cnt;
                        countyCounts.TryGetValue(a2Name, out cnt);
                        countyCounts[a2Name] = cnt + 1;
                    }
                }
            }

            foreach (var f in feats) {
                if (f.Lat < minLat) minLat = f.Lat;
                if (f.Lat > maxLat) maxLat = f.Lat;
                if (f.Lon < minLon) minLon = f.Lon;
                if (f.Lon > maxLon) maxLon = f.Lon;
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
                if (!catalogTiles.ContainsKey(tid)) {
                    if (localDemSizes.ContainsKey(tid)) {
                        catalogTiles[tid] = new long[] { localDemSizes[tid], 1 }; // 1 = local PMD1
                    } else if (skadiSizes.ContainsKey(tid)) {
                        catalogTiles[tid] = new long[] { skadiSizes[tid], 0 }; // 0 = AWS Skadi HGT
                    }
                }
            }

            // Collect ALL counties / districts / unitary authorities in this pack (no cap so every UK county, Irish county, US county & Indian district is searchable!)
            var countiesList = countyCounts.OrderByDescending(kv => kv.Value).Select(kv => kv.Key).ToList();
            var countySeen = new HashSet<string>(countiesList, StringComparer.OrdinalIgnoreCase);

            // Auto-build searchable keywords from comma-separated ExtraKeywords (ceremonial/historic counties & parks) + top cities + top peaks
            var kwSet = new List<string>();
            var kwSeen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (!string.IsNullOrEmpty(extraKw)) {
                foreach (var phrase in extraKw.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries)) {
                    string p = phrase.Trim();
                    if (p.Length >= 2 && kwSeen.Add(p)) kwSet.Add(p);
                }
            }
            foreach (var f in feats.Where(x => x.Cat == 6).OrderByDescending(x => x.Pop).Take(10)) {
                if (!countySeen.Contains(f.Name) && kwSeen.Add(f.Name)) kwSet.Add(f.Name);
            }
            foreach (var f in feats.Where(x => x.Cat == 0 || x.Cat == 4).OrderByDescending(x => x.Imp).Take(8)) {
                if (!countySeen.Contains(f.Name) && kwSeen.Add(f.Name)) kwSet.Add(f.Name);
            }

            string relFile = "data/packs/" + id + ".json.gz";
            string absFile = Path.Combine(packsDir, id + ".json.gz");
            byte[] gzBytes = WritePeaksGz(absFile, id, version, feats);

            return new PackNode {
                id = id,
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
                v = version
            };
        }

        public static string Run(string rootDir, string rawDir, string skadiCachePath) {
            string dataDir = Path.Combine(rootDir, "data");
            string demDir = Path.Combine(dataDir, "dem");
            string packsDir = Path.Combine(dataDir, "packs");
            string richPeaksPath = Path.Combine(dataDir, "peaks.json.gz");
            string version = DateTime.UtcNow.ToString("yyyyMMdd-HHmm");

            // Clean old generated pack files
            foreach (var old in Directory.GetFiles(packsDir, "*.json.gz")) File.Delete(old);

            // Load local Copernicus PMD1 DEM sizes
            var localDemSizes = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
            if (Directory.Exists(demDir)) {
                foreach (var fp in Directory.GetFiles(demDir, "*.dem.gz")) {
                    string tid = Path.GetFileName(fp).Replace(".dem.gz", "");
                    localDemSizes[tid] = new FileInfo(fp).Length;
                }
            }

            // Load AWS Skadi sizes
            var jss = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
            var skadiRaw = jss.Deserialize<Dictionary<string, object>>(File.ReadAllText(skadiCachePath, Encoding.UTF8));
            var skadiSizes = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
            foreach (var kv in skadiRaw) skadiSizes[kv.Key] = Convert.ToInt64(kv.Value);

            var admin1Names = LoadAdmin1(Path.Combine(rawDir, "admin1CodesASCII.txt"));
            var admin2Names = LoadAdmin2(Path.Combine(rawDir, "admin2Codes.txt"));
            Console.WriteLine("  Loaded " + admin2Names.Count + " GeoNames counties/districts (Admin2) for GB, IE, IN, US.");
            var richOsmPeaks = LoadExistingRichPeaks(richPeaksPath);
            Console.WriteLine("  Loaded " + richOsmPeaks.Count + " rich OSM+Wikipedia SW UK features to preserve.");

            var templates = BuildSubRegionTemplates();
            var catalogTiles = new Dictionary<string, long[]>(StringComparer.OrdinalIgnoreCase);

            var countries = new[] {
                new { Code = "GB", Name = "United Kingdom", MinPop = 1500 },
                new { Code = "IE", Name = "Ireland",        MinPop = 1000 },
                new { Code = "IN", Name = "India",          MinPop = 25000 },
                new { Code = "US", Name = "United States",  MinPop = 10000 }
            };

            var tree = new List<PackNode>();
            int totalPacks = 0;
            long totalPeaksBytes = 0;
            long totalPeaksCount = 0;

            foreach (var c in countries) {
                Console.WriteLine("Processing " + c.Name + " (" + c.Code + ")...");
                string zipPath = Path.Combine(rawDir, "geonames_" + c.Code + ".zip");
                var feats = ParseGeoNamesZip(zipPath, c.Code, c.MinPop);
                if (c.Code == "GB" && richOsmPeaks.Count > 0) {
                    feats.AddRange(richOsmPeaks);
                }
                Console.WriteLine("  Extracted " + feats.Count + " raw features.");

                var countryNode = new PackNode {
                    id = c.Code.ToLowerInvariant(),
                    name = c.Name,
                    level = "country",
                    code = c.Code,
                    keywords = c.Code == "GB" ? "UK, Britain, Great Britain" : (c.Code == "US" ? "USA, US, America" : (c.Code == "IE" ? "Eire, Republic of Ireland" : "Bharat")),
                    children = new List<PackNode>()
                };

                // Reassign GeoNames "00" (unassigned/offshore) features to nearest valid Admin1 region
                var validA1 = feats
                    .Where(f => f.Admin1 != "00" && admin1Names.ContainsKey(c.Code + "." + f.Admin1))
                    .GroupBy(f => f.Admin1)
                    .Select(g => new { Code = g.Key, Lat = g.Average(x => x.Lat), Lon = g.Average(x => x.Lon) })
                    .ToList();
                foreach (var f in feats) {
                    if (f.Admin1 == "00" || !admin1Names.ContainsKey(c.Code + "." + f.Admin1)) {
                        string bestA1 = null;
                        double bestD2 = double.MaxValue;
                        foreach (var a in validA1) {
                            double d2 = (f.Lat - a.Lat) * (f.Lat - a.Lat) + (f.Lon - a.Lon) * (f.Lon - a.Lon);
                            if (d2 < bestD2) { bestD2 = d2; bestA1 = a.Code; }
                        }
                        if (bestA1 != null) f.Admin1 = bestA1;
                    }
                }

                // Group by Admin1 (Nation / Province / State)
                var byAdmin1 = feats.Where(f => f.Admin1 != "00").GroupBy(f => f.Admin1).OrderBy(g => {
                    string k = c.Code + "." + g.Key;
                    return admin1Names.ContainsKey(k) ? admin1Names[k] : g.Key;
                });

                foreach (var grp in byAdmin1) {
                    string a1Key = c.Code + "." + grp.Key;
                    string a1Name = admin1Names.ContainsKey(a1Key) ? admin1Names[a1Key] : grp.Key;
                    // Friendly display names for UK nations
                    if (a1Key == "GB.ENG") a1Name = "England";
                    else if (a1Key == "GB.SCT") a1Name = "Scotland";
                    else if (a1Key == "GB.WLS") a1Name = "Wales";
                    else if (a1Key == "GB.NIR") a1Name = "Northern Ireland";

                    var a1Feats = grp.ToList();
                    string a1Slug = c.Code.ToLowerInvariant() + "-" + Slugify(a1Name);

                    // Count unique land tiles in this Admin1
                    var a1Tiles = new HashSet<string>();
                    foreach (var f in a1Feats) {
                        string tid = TileId((int)Math.Floor(f.Lat), (int)Math.Floor(f.Lon));
                        if (localDemSizes.ContainsKey(tid) || skadiSizes.ContainsKey(tid)) a1Tiles.Add(tid);
                    }
                    if (a1Tiles.Count == 0) continue;

                    List<SubRegionSpec> customSubs;
                    if (templates.TryGetValue(a1Key, out customSubs)) {
                        if (customSubs.Count == 1) {
                            var sp = customSubs[0];
                            var leaf = BuildLeafPack(a1Slug, a1Name, "region", sp.Desc, sp.ExtraKeywords, a1Feats, admin2Names, localDemSizes, skadiSizes, catalogTiles, packsDir, version);
                            if (leaf != null) {
                                countryNode.children.Add(leaf);
                                totalPacks++; totalPeaksBytes += leaf.peaksBytes; totalPeaksCount += leaf.peaksCount;
                            }
                        } else {
                            var regionNode = new PackNode {
                                id = a1Slug,
                                name = a1Name,
                                level = "region",
                                children = new List<PackNode>()
                            };
                            var assigned = new HashSet<int>();
                            foreach (var sp in customSubs) {
                                var subFeats = new List<Feature>();
                                for (int idx = 0; idx < a1Feats.Count; idx++) {
                                    var f = a1Feats[idx];
                                    if (f.Lat >= sp.MinLat && f.Lat <= sp.MaxLat && f.Lon >= sp.MinLon && f.Lon <= sp.MaxLon) {
                                        subFeats.Add(f);
                                        assigned.Add(idx);
                                    }
                                }
                                var leaf = BuildLeafPack(a1Slug + "-" + sp.Id, sp.Name, "subregion", sp.Desc, sp.ExtraKeywords, subFeats, admin2Names, localDemSizes, skadiSizes, catalogTiles, packsDir, version);
                                if (leaf != null) {
                                    regionNode.children.Add(leaf);
                                    totalPacks++; totalPeaksBytes += leaf.peaksBytes; totalPeaksCount += leaf.peaksCount;
                                }
                            }
                            if (regionNode.children.Count > 0) countryNode.children.Add(regionNode);
                        }
                    } else if (a1Tiles.Count <= 10) {
                        // Compact state/region — directly downloadable at Level 2!
                        var leaf = BuildLeafPack(a1Slug, a1Name, "region", a1Name + ", " + c.Name, a1Name, a1Feats, admin2Names, localDemSizes, skadiSizes, catalogTiles, packsDir, version);
                        if (leaf != null) {
                            countryNode.children.Add(leaf);
                            totalPacks++; totalPeaksBytes += leaf.peaksBytes; totalPeaksCount += leaf.peaksCount;
                        }
                    } else {
                        // Auto-subdivide larger states (>10 tiles) into compact geographic quadrants/halves so users can minimise download size
                        double minLat = a1Feats.Min(f => f.Lat), maxLat = a1Feats.Max(f => f.Lat);
                        double minLon = a1Feats.Min(f => f.Lon), maxLon = a1Feats.Max(f => f.Lon);
                        double midLat = (minLat + maxLat) * 0.5;
                        double midLon = (minLon + maxLon) * 0.5;
                        bool splitQuad = a1Tiles.Count > 20;
                        bool splitNS = (maxLat - minLat) >= (maxLon - minLon) * 0.85;

                        var regionNode = new PackNode {
                            id = a1Slug,
                            name = a1Name,
                            level = "region",
                            children = new List<PackNode>()
                        };

                        var buckets = new List<Tuple<string, string, List<Feature>>>();
                        if (splitQuad) {
                            buckets.Add(Tuple.Create("nw", "North West " + a1Name, a1Feats.Where(f => f.Lat >= midLat && f.Lon < midLon).ToList()));
                            buckets.Add(Tuple.Create("ne", "North East " + a1Name, a1Feats.Where(f => f.Lat >= midLat && f.Lon >= midLon).ToList()));
                            buckets.Add(Tuple.Create("sw", "South West " + a1Name, a1Feats.Where(f => f.Lat < midLat && f.Lon < midLon).ToList()));
                            buckets.Add(Tuple.Create("se", "South East " + a1Name, a1Feats.Where(f => f.Lat < midLat && f.Lon >= midLon).ToList()));
                        } else if (splitNS) {
                            buckets.Add(Tuple.Create("north", "North " + a1Name, a1Feats.Where(f => f.Lat >= midLat).ToList()));
                            buckets.Add(Tuple.Create("south", "South " + a1Name, a1Feats.Where(f => f.Lat < midLat).ToList()));
                        } else {
                            buckets.Add(Tuple.Create("west", "West " + a1Name, a1Feats.Where(f => f.Lon < midLon).ToList()));
                            buckets.Add(Tuple.Create("east", "East " + a1Name, a1Feats.Where(f => f.Lon >= midLon).ToList()));
                        }

                        foreach (var b in buckets) {
                            if (b.Item3.Count == 0) continue;
                            var leaf = BuildLeafPack(a1Slug + "-" + b.Item1, b.Item2, "subregion", b.Item2 + " (" + c.Name + ")", a1Name, b.Item3, admin2Names, localDemSizes, skadiSizes, catalogTiles, packsDir, version);
                            if (leaf != null) {
                                regionNode.children.Add(leaf);
                                totalPacks++; totalPeaksBytes += leaf.peaksBytes; totalPeaksCount += leaf.peaksCount;
                            }
                        }
                        if (regionNode.children.Count == 1) {
                            // Collapse single child directly to region level
                            regionNode.children[0].level = "region";
                            regionNode.children[0].name = a1Name;
                            countryNode.children.Add(regionNode.children[0]);
                        } else if (regionNode.children.Count > 1) {
                            countryNode.children.Add(regionNode);
                        }
                    }
                }
                tree.Add(countryNode);
            }

            // Write data/catalog.json
            var catalogObj = new Dictionary<string, object> {
                { "schema", "peakmatcher-catalog-v3" },
                { "generatedUtc", DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ") },
                { "v", version },
                { "skadiBaseUrl", "https://elevation-tiles-prod.s3.amazonaws.com/skadi" },
                { "localDemBaseUrl", "./data/dem" },
                { "tiles", catalogTiles },
                { "tree", tree }
            };

            string catPath = Path.Combine(dataDir, "catalog.json");
            string catJson = jss.Serialize(catalogObj);
            File.WriteAllText(catPath, catJson, Encoding.UTF8);

            return string.Format(
                "Catalog built: {0} leaf packs | {1:N0} total named features ({2:N2} MB gzipped) | {3} unique 1x1 deg DEM tiles ({4} local Copernicus, {5} AWS Skadi) | catalog.json {6:N1} KB",
                totalPacks, totalPeaksCount, totalPeaksBytes / 1048576.0,
                catalogTiles.Count,
                catalogTiles.Count(kv => kv.Value[1] == 1),
                catalogTiles.Count(kv => kv.Value[1] == 0),
                new FileInfo(catPath).Length / 1024.0
            );
        }
    }
}
"@

Add-Type -TypeDefinition $csharp -ReferencedAssemblies "System.IO.Compression", "System.IO.Compression.FileSystem", "System.Web.Extensions"
$summary = [PeakMatcherGlobal.Builder]::Run($rootDir, $rawDir, $skadiCachePath)
Write-Host ""
Write-Host "=== Global Pack Build Complete ==="
Write-Host $summary
