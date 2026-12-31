<#
.SYNOPSIS
  Global offline data builder for PeakMatcher SPWA.
  Downloads Copernicus DEM GLO-30 (30m) GeoTIFF tiles from AWS S3 Open Data and
  OpenStreetMap named peaks (natural=peak, natural=volcano) via Overpass API for
  any latitude/longitude bounding box on Earth, then packs them into compact
  offline binary DEM tiles (.dem.gz) and peaks.json.gz.

.EXAMPLE
  # Build Devon + surrounding horizon buffer (full 30m resolution):
  .\scripts\build-data.ps1 -RegionName "Devon & South West UK" -MinLat 50 -MaxLat 52 -MinLon -6 -MaxLon -2

  # Build with 2x downsampling (~60m) for smaller footprint:
  .\scripts\build-data.ps1 -RegionName "Whole UK" -MinLat 49 -MaxLat 61 -MinLon -9 -MaxLon 2 -Downsample 2
#>
param(
    [string]$RegionName = "Devon & South West UK",
    [int]$MinLat = 50,
    [int]$MaxLat = 52,
    [int]$MinLon = -6,
    [int]$MaxLon = -2,
    [int]$Downsample = 1,
    [string]$GeoNamesCountry = "GB",
    [string]$OutDir = "",
    [switch]$SkipPeaks,
    [switch]$ForceRedownload
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

if (-not $OutDir) {
    $OutDir = Join-Path (Split-Path -Parent $PSScriptRoot) "data"
}
$demDir = Join-Path $OutDir "dem"
$rawDir = Join-Path $env:TEMP "peakmatcher_raw_cache"
New-Item -ItemType Directory -Force -Path $demDir | Out-Null
New-Item -ItemType Directory -Force -Path $rawDir | Out-Null

# Compile embedded C# GeoTIFF decoder + PMD1 binary packer (zero external dependencies)
$csharp = @'
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Text;

namespace PeakMatcherData
{
    public class DemGrid
    {
        public int Width;
        public int Height;
        public double MinLat;
        public double MaxLat;
        public double MinLon;
        public double MaxLon;
        public short[] Elevations; // Row-major, north-to-south, west-to-east, in meters
        public short MinElev;
        public short MaxElev;
        public bool HasLand;

        public short Sample(double lat, double lon)
        {
            if (lat < MinLat || lat > MaxLat || lon < MinLon || lon > MaxLon) return short.MinValue;
            double u = (lon - MinLon) / (MaxLon - MinLon) * (Width - 1);
            double v = (MaxLat - lat) / (MaxLat - MinLat) * (Height - 1);
            int x = Math.Max(0, Math.Min(Width - 1, (int)Math.Round(u)));
            int y = Math.Max(0, Math.Min(Height - 1, (int)Math.Round(v)));
            return Elevations[y * Width + x];
        }

        public short SampleMaxNeighborhood(double lat, double lon, int radiusPx)
        {
            if (lat < MinLat || lat > MaxLat || lon < MinLon || lon > MaxLon) return short.MinValue;
            double u = (lon - MinLon) / (MaxLon - MinLon) * (Width - 1);
            double v = (MaxLat - lat) / (MaxLat - MinLat) * (Height - 1);
            int cx = Math.Max(0, Math.Min(Width - 1, (int)Math.Round(u)));
            int cy = Math.Max(0, Math.Min(Height - 1, (int)Math.Round(v)));
            short best = short.MinValue;
            for (int dy = -radiusPx; dy <= radiusPx; dy++)
            {
                int y = cy + dy;
                if (y < 0 || y >= Height) continue;
                for (int dx = -radiusPx; dx <= radiusPx; dx++)
                {
                    int x = cx + dx;
                    if (x < 0 || x >= Width) continue;
                    short val = Elevations[y * Width + x];
                    if (val > best) best = val;
                }
            }
            return best;
        }
    }

    public static class CogProcessor
    {
        private static ushort ReadU16(byte[] b, int o, bool le)
        {
            return le ? (ushort)(b[o] | (b[o + 1] << 8)) : (ushort)((b[o] << 8) | b[o + 1]);
        }
        private static uint ReadU32(byte[] b, int o, bool le)
        {
            return le
                ? (uint)(b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24))
                : (uint)((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);
        }
        private static double ReadF64(byte[] b, int o, bool le)
        {
            if (le == BitConverter.IsLittleEndian) return BitConverter.ToDouble(b, o);
            byte[] tmp = new byte[8];
            for (int i = 0; i < 8; i++) tmp[i] = b[o + 7 - i];
            return BitConverter.ToDouble(tmp, 0);
        }

        private static uint[] ReadUIntArray(byte[] data, int type, int count, uint valOrOff, bool le)
        {
            uint[] arr = new uint[count];
            int elemSize = (type == 3) ? 2 : 4;
            if (count * elemSize <= 4)
            {
                if (type == 3)
                {
                    arr[0] = le ? (valOrOff & 0xFFFF) : (valOrOff >> 16);
                    if (count > 1) arr[1] = le ? (valOrOff >> 16) : (valOrOff & 0xFFFF);
                }
                else
                {
                    arr[0] = valOrOff;
                }
                return arr;
            }
            int off = (int)valOrOff;
            for (int i = 0; i < count; i++)
            {
                arr[i] = (type == 3) ? ReadU16(data, off + i * 2, le) : ReadU32(data, off + i * 4, le);
            }
            return arr;
        }

        private static byte[] DecompressZlib(byte[] src, int offset, int length, int expectedBytes)
        {
            // Skip 2-byte zlib header (RFC 1950)
            using (var ms = new MemoryStream(src, offset + 2, length - 2))
            using (var ds = new DeflateStream(ms, CompressionMode.Decompress))
            using (var outMs = new MemoryStream(expectedBytes))
            {
                ds.CopyTo(outMs);
                return outMs.ToArray();
            }
        }

        public static DemGrid DecodeCopernicusTiff(string tifPath, int latFloor, int lonFloor, int downsample)
        {
            byte[] data = File.ReadAllBytes(tifPath);
            bool le = (data[0] == 'I' && data[1] == 'I');
            if (!le && !(data[0] == 'M' && data[1] == 'M'))
                throw new InvalidDataException("Not a valid TIFF file: " + tifPath);

            int ifdOff = (int)ReadU32(data, 4, le);
            int numEntries = ReadU16(data, ifdOff, le);

            int imgW = 0, imgH = 0, bits = 32, compression = 1, predictor = 1, sampleFormat = 3;
            int tileW = 0, tileH = 0;
            uint[] tileOffsets = null;
            uint[] tileCounts = null;
            uint[] stripOffsets = null;
            uint[] stripCounts = null;
            int rowsPerStrip = 0;

            for (int i = 0; i < numEntries; i++)
            {
                int pos = ifdOff + 2 + i * 12;
                int tag = ReadU16(data, pos, le);
                int type = ReadU16(data, pos + 2, le);
                int count = (int)ReadU32(data, pos + 4, le);
                uint val = ReadU32(data, pos + 8, le);

                switch (tag)
                {
                    case 256: imgW = (int)ReadUIntArray(data, type, 1, val, le)[0]; break;
                    case 257: imgH = (int)ReadUIntArray(data, type, 1, val, le)[0]; break;
                    case 258: bits = (int)ReadUIntArray(data, type, 1, val, le)[0]; break;
                    case 259: compression = (int)ReadUIntArray(data, type, 1, val, le)[0]; break;
                    case 273: stripOffsets = ReadUIntArray(data, type, count, val, le); break;
                    case 278: rowsPerStrip = (int)ReadUIntArray(data, type, 1, val, le)[0]; break;
                    case 279: stripCounts = ReadUIntArray(data, type, count, val, le); break;
                    case 317: predictor = (int)ReadUIntArray(data, type, 1, val, le)[0]; break;
                    case 322: tileW = (int)ReadUIntArray(data, type, 1, val, le)[0]; break;
                    case 323: tileH = (int)ReadUIntArray(data, type, 1, val, le)[0]; break;
                    case 324: tileOffsets = ReadUIntArray(data, type, count, val, le); break;
                    case 325: tileCounts = ReadUIntArray(data, type, count, val, le); break;
                    case 339: sampleFormat = (int)ReadUIntArray(data, type, 1, val, le)[0]; break;
                }
            }

            if (bits != 32 || sampleFormat != 3)
                throw new NotSupportedException(string.Format("Expected Float32 TIFF, got bits={0} fmt={1}", bits, sampleFormat));
            if (compression != 1 && compression != 8 && compression != 32946)
                throw new NotSupportedException("Unsupported TIFF compression: " + compression);

            float[] rawGrid = new float[imgW * imgH];
            byte[] fbuf = new byte[4];

            if (tileOffsets != null && tileW > 0 && tileH > 0)
            {
                int tilesAcross = (imgW + tileW - 1) / tileW;
                int tilesDown = (imgH + tileH - 1) / tileH;
                int expectedTileBytes = tileW * tileH * 4;

                for (int ty = 0; ty < tilesDown; ty++)
                {
                    for (int tx = 0; tx < tilesAcross; tx++)
                    {
                        int tIdx = ty * tilesAcross + tx;
                        int tOff = (int)tileOffsets[tIdx];
                        int tLen = (int)tileCounts[tIdx];
                        byte[] tileBytes;
                        if (compression == 1)
                        {
                            tileBytes = new byte[tLen];
                            Buffer.BlockCopy(data, tOff, tileBytes, 0, tLen);
                        }
                        else
                        {
                            tileBytes = DecompressZlib(data, tOff, tLen, expectedTileBytes);
                        }

                        int yStart = ty * tileH;
                        int xStart = tx * tileW;
                        int copyH = Math.Min(tileH, imgH - yStart);
                        int copyW = Math.Min(tileW, imgW - xStart);
                        int rowStride = tileW * 4;

                        for (int r = 0; r < copyH; r++)
                        {
                            int rOff = r * rowStride;
                            if (predictor == 3)
                            {
                                // Undo horizontal byte differencing across full tile row
                                for (int i = 1; i < rowStride; i++)
                                {
                                    tileBytes[rOff + i] = (byte)(tileBytes[rOff + i] + tileBytes[rOff + i - 1]);
                                }
                                // Unshuffle big-endian float byte planes into little-endian float32
                                int destRow = (yStart + r) * imgW + xStart;
                                int p0 = rOff;
                                int p1 = rOff + tileW;
                                int p2 = rOff + 2 * tileW;
                                int p3 = rOff + 3 * tileW;
                                for (int c = 0; c < copyW; c++)
                                {
                                    fbuf[0] = tileBytes[p3 + c];
                                    fbuf[1] = tileBytes[p2 + c];
                                    fbuf[2] = tileBytes[p1 + c];
                                    fbuf[3] = tileBytes[p0 + c];
                                    rawGrid[destRow + c] = BitConverter.ToSingle(fbuf, 0);
                                }
                            }
                            else
                            {
                                int destRow = (yStart + r) * imgW + xStart;
                                for (int c = 0; c < copyW; c++)
                                {
                                    int p = rOff + c * 4;
                                    if (le == BitConverter.IsLittleEndian)
                                    {
                                        rawGrid[destRow + c] = BitConverter.ToSingle(tileBytes, p);
                                    }
                                    else
                                    {
                                        fbuf[0] = tileBytes[p + 3];
                                        fbuf[1] = tileBytes[p + 2];
                                        fbuf[2] = tileBytes[p + 1];
                                        fbuf[3] = tileBytes[p];
                                        rawGrid[destRow + c] = BitConverter.ToSingle(fbuf, 0);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            else if (stripOffsets != null)
            {
                throw new NotSupportedException("Stripped TIFF not expected for Copernicus COG");
            }

            // Downsample cleanly (using max-preserving blend or average; for horizons, slight peak preservation matters!)
            int ds = Math.Max(1, downsample);
            int outW = (imgW + ds - 1) / ds;
            int outH = (imgH + ds - 1) / ds;
            short[] elev = new short[outW * outH];
            short minE = short.MaxValue;
            short maxE = short.MinValue;
            bool hasLand = false;

            for (int oy = 0; oy < outH; oy++)
            {
                int sy0 = oy * ds;
                int sy1 = Math.Min(imgH, sy0 + ds);
                for (int ox = 0; ox < outW; ox++)
                {
                    int sx0 = ox * ds;
                    int sx1 = Math.Min(imgW, sx0 + ds);
                    float sum = 0f;
                    float peak = -1e9f;
                    int cnt = 0;
                    for (int sy = sy0; sy < sy1; sy++)
                    {
                        int row = sy * imgW;
                        for (int sx = sx0; sx < sx1; sx++)
                        {
                            float v = rawGrid[row + sx];
                            if (float.IsNaN(v) || float.IsInfinity(v) || v < -500f || v > 9000f) v = 0f;
                            sum += v;
                            if (v > peak) peak = v;
                            cnt++;
                        }
                    }
                    // When downsampling, preserve 35% of local max so sharp ridges/summits don't get flattened
                    float avg = cnt > 0 ? (sum / cnt) : 0f;
                    float finalVal = (ds == 1) ? avg : (0.65f * avg + 0.35f * peak);
                    short q = (short)Math.Round(finalVal);
                    elev[oy * outW + ox] = q;
                    if (q < minE) minE = q;
                    if (q > maxE) maxE = q;
                    if (q > 1) hasLand = true;
                }
            }

            return new DemGrid
            {
                Width = outW,
                Height = outH,
                MinLat = latFloor,
                MaxLat = latFloor + 1.0,
                MinLon = lonFloor,
                MaxLon = lonFloor + 1.0,
                Elevations = elev,
                MinElev = minE,
                MaxElev = maxE,
                HasLand = hasLand
            };
        }

        public static long WritePmd1Gz(DemGrid grid, string outGzPath)
        {
            int n = grid.Width * grid.Height;
            byte[] hiBytes = new byte[n];
            byte[] loBytes = new byte[n];

            // Per-row horizontal delta + ZigZag encoding, split into high-byte and low-byte streams
            for (int y = 0; y < grid.Height; y++)
            {
                int row = y * grid.Width;
                int prev = 0;
                for (int x = 0; x < grid.Width; x++)
                {
                    int cur = grid.Elevations[row + x];
                    int delta = cur - prev;
                    prev = cur;
                    // ZigZag to uint16: small signed deltas map to tiny unsigned numbers (high byte = 0)
                    int zz = (delta << 1) ^ (delta >> 31);
                    ushort u = (ushort)(zz & 0xFFFF);
                    hiBytes[row + x] = (byte)(u >> 8);
                    loBytes[row + x] = (byte)(u & 0xFF);
                }
            }

            using (var ms = new MemoryStream())
            {
                using (var gz = new GZipStream(ms, CompressionLevel.Optimal, true))
                using (var bw = new BinaryWriter(gz))
                {
                    // 32-byte header
                    bw.Write(Encoding.ASCII.GetBytes("PMD1"));
                    bw.Write((ushort)grid.Width);
                    bw.Write((ushort)grid.Height);
                    bw.Write((float)grid.MinLat);
                    bw.Write((float)grid.MaxLat);
                    bw.Write((float)grid.MinLon);
                    bw.Write((float)grid.MaxLon);
                    bw.Write(1.0f);   // scale (meters per unit)
                    bw.Write((uint)1); // flags: bit 0 = row-delta zigzag byte-split
                    bw.Write(hiBytes);
                    bw.Write(loBytes);
                }
                byte[] outBytes = ms.ToArray();
                File.WriteAllBytes(outGzPath, outBytes);
                return outBytes.Length;
            }
        }

        // Compute DEM-backed peak height & local topographic dominance/relief across loaded tile dictionary
        public static double[] AnalyzePeakFromDems(Dictionary<string, DemGrid> tiles, double lat, double lon)
        {
            Func<double, double, double> sample = (la, lo) =>
            {
                int lf = (int)Math.Floor(la);
                int loF = (int)Math.Floor(lo);
                string key = string.Format("{0}{1:00}{2}{3:000}",
                    lf >= 0 ? "N" : "S", Math.Abs(lf),
                    loF >= 0 ? "E" : "W", Math.Abs(loF));
                DemGrid g;
                if (!tiles.TryGetValue(key, out g)) return double.NaN;
                short s = g.Sample(la, lo);
                return s == short.MinValue ? double.NaN : (double)s;
            };

            int latF = (int)Math.Floor(lat);
            int lonF = (int)Math.Floor(lon);
            string centerKey = string.Format("{0}{1:00}{2}{3:000}",
                latF >= 0 ? "N" : "S", Math.Abs(latF),
                lonF >= 0 ? "E" : "W", Math.Abs(lonF));
            DemGrid cg;
            double demEle = double.NaN;
            if (tiles.TryGetValue(centerKey, out cg))
            {
                short s = cg.SampleMaxNeighborhood(lat, lon, 2);
                if (s != short.MinValue) demEle = s;
            }
            if (double.IsNaN(demEle)) return new double[] { double.NaN, 0.0, 0.0 };

            double cosLat = Math.Cos(lat * Math.PI / 180.0);
            double degPerKmLat = 1.0 / 111.32;
            double degPerKmLon = 1.0 / (111.32 * Math.Max(0.1, cosLat));

            double minAround = demEle;
            double maxNear = -9999.0;
            double[] ringsKm = new double[] { 0.75, 1.8, 4.0 };
            for (int ri = 0; ri < ringsKm.Length; ri++)
            {
                double r = ringsKm[ri];
                int dirs = 16;
                for (int d = 0; d < dirs; d++)
                {
                    double ang = d * (2.0 * Math.PI / dirs);
                    double la = lat + Math.Cos(ang) * r * degPerKmLat;
                    double lo = lon + Math.Sin(ang) * r * degPerKmLon;
                    double e = sample(la, lo);
                    if (!double.IsNaN(e))
                    {
                        if (e < minAround) minAround = e;
                        if (ri <= 1 && e > maxNear) maxNear = e;
                    }
                }
            }
            double relief = Math.Max(0.0, demEle - minAround);
            double dominance = (maxNear > -9000.0) ? (demEle - maxNear) : 0.0;
            return new double[] { demEle, relief, dominance };
        }
    }
}
'@

Add-Type -TypeDefinition $csharp -Language CSharp

function Format-TileId([int]$lat, [int]$lon) {
    $ns = if ($lat -ge 0) { "N" } else { "S" }
    $ew = if ($lon -ge 0) { "E" } else { "W" }
    return ("{0}{1:00}{2}{3:000}" -f $ns, [Math]::Abs($lat), $ew, [Math]::Abs($lon))
}

function Get-CopernicusUrl([int]$lat, [int]$lon) {
    $ns = if ($lat -ge 0) { "N" } else { "S" }
    $ew = if ($lon -ge 0) { "E" } else { "W" }
    $folder = "Copernicus_DSM_COG_10_{0}{1:00}_00_{2}{3:000}_00_DEM" -f $ns, [Math]::Abs($lat), $ew, [Math]::Abs($lon)
    return "https://copernicus-dem-30m.s3.amazonaws.com/$folder/$folder.tif"
}

Write-Host "=== PeakMatcher Global Data Builder ==="
Write-Host "Region: $RegionName | BBox: [$MinLat..$MaxLat N, $MinLon..$MaxLon E] | Downsample: ${Downsample}x"

$loadedTiles = New-Object 'System.Collections.Generic.Dictionary[string,PeakMatcherData.DemGrid]'
$manifestTiles = @()
$totalDemBytes = 0L

for ($lat = $MinLat; $lat -lt $MaxLat; $lat++) {
    for ($lon = $MinLon; $lon -lt $MaxLon; $lon++) {
        $tileId = Format-TileId $lat $lon
        $url = Get-CopernicusUrl $lat $lon
        $tifPath = Join-Path $rawDir "$tileId.tif"
        $outGz = Join-Path $demDir "$tileId.dem.gz"

        if ($ForceRedownload -or -not (Test-Path $tifPath)) {
            Write-Host "Downloading $tileId from Copernicus GLO-30..." -NoNewline
            try {
                $wc = New-Object System.Net.WebClient
                $wc.DownloadFile($url, $tifPath)
                $rawMb = [Math]::Round((Get-Item $tifPath).Length / 1MB, 2)
                Write-Host " OK ($rawMb MB raw GeoTIFF)"
            } catch {
                $statusCode = $null
                if ($_.Exception.InnerException -and $_.Exception.InnerException.Response) {
                    $statusCode = [int]$_.Exception.InnerException.Response.StatusCode
                }
                if ($statusCode -eq 404) {
                    Write-Host " skipped (ocean-only tile, HTTP 404)"
                    continue
                }
                throw
            }
        } else {
            Write-Host "Using cached raw GeoTIFF for $tileId"
        }

        Write-Host "  Decoding & packing $tileId..." -NoNewline
        $grid = [PeakMatcherData.CogProcessor]::DecodeCopernicusTiff($tifPath, $lat, $lon, $Downsample)
        if (-not $grid.HasLand) {
            Write-Host " skipped (no land elevation > 1m)"
            continue
        }
        $gzBytes = [PeakMatcherData.CogProcessor]::WritePmd1Gz($grid, $outGz)
        $loadedTiles[$tileId] = $grid
        $totalDemBytes += $gzBytes
        $gzMb = [Math]::Round($gzBytes / 1MB, 2)
        Write-Host " OK ($($grid.Width)x$($grid.Height), elev $($grid.MinElev)..$($grid.MaxElev)m, packed $gzMb MB)"

        $manifestTiles += [ordered]@{
            id      = $tileId
            lat     = $lat
            lon     = $lon
            width   = $grid.Width
            height  = $grid.Height
            minElev = $grid.MinElev
            maxElev = $grid.MaxElev
            bytes   = $gzBytes
            file    = "data/dem/$tileId.dem.gz"
        }
    }
}

Write-Host ("Total packed DEM size: {0:N2} MB across {1} land tiles" -f ($totalDemBytes / 1MB), $manifestTiles.Count)

# Fetch global-schema features: Expanded OpenStreetMap + GeoNames (peaks, hills, headlands, islands, landmarks, bays, villages)
$peaksGzPath = Join-Path $OutDir "peaks.json.gz"
$peakCount = 0
$peaksBytes = 0L

function Normalize-FeatureName([string]$s) {
    if (-not $s) { return "" }
    $n = $s.ToLowerInvariant()
    $n = $n -replace "[\u2018\u2019'`".\-]", ""
    $n = $n -replace "\s+", " "
    return $n.Trim()
}

if (-not $SkipPeaks) {
    # Category codes: 0=peak, 1=hill, 2=headland, 3=island, 4=landmark, 5=bay, 6=village
    $rawFeatures = New-Object System.Collections.ArrayList

    Write-Host "1/2 Querying OpenStreetMap Overpass API for global terrain, coastline & landmark features in [$MinLat,$MinLon,$MaxLat,$MaxLon]..."
    $overpassQuery = @"
[out:json][timeout:120];
(
  node["natural"~"^(peak|volcano|hill|ridge|cape|headland|cliff)$"]["name"]($MinLat,$MinLon,$MaxLat,$MaxLon);
  way["natural"~"^(hill|ridge|cape|headland|cliff)$"]["name"]($MinLat,$MinLon,$MaxLat,$MaxLon);
  node["place"~"^(island|islet|village|town)$"]["name"]($MinLat,$MinLon,$MaxLat,$MaxLon);
  way["place"~"^(island|islet)$"]["name"]($MinLat,$MinLon,$MaxLat,$MaxLon);
  node["man_made"~"^(lighthouse|breakwater)$"]["name"]($MinLat,$MinLon,$MaxLat,$MaxLon);
  way["man_made"~"^(lighthouse|breakwater)$"]["name"]($MinLat,$MinLon,$MaxLat,$MaxLon);
  node["historic"~"^(fort|castle)$"]["name"]($MinLat,$MinLon,$MaxLat,$MaxLon);
  way["historic"~"^(fort|castle)$"]["name"]($MinLat,$MinLon,$MaxLat,$MaxLon);
  node["natural"="bay"]["name"]($MinLat,$MinLon,$MaxLat,$MaxLon);
  way["natural"="bay"]["name"]($MinLat,$MinLon,$MaxLat,$MaxLon);
);
out center tags;
"@
    $endpoints = @(
        "https://overpass-api.de/api/interpreter",
        "https://overpass.kumi.systems/api/interpreter",
        "https://maps.mail.ru/osm/tools/overpass/api/interpreter"
    )
    $osmJson = $null
    foreach ($ep in $endpoints) {
        try {
            Write-Host "  Trying $ep..."
            $resp = Invoke-RestMethod -Uri $ep -Method Post -Headers @{ 'User-Agent' = 'PeakMatcher-DataBuilder/2.0'; 'Accept' = 'application/json' } -Body @{ data = $overpassQuery } -TimeoutSec 150
            if ($resp -and $resp.elements) {
                $osmJson = $resp
                break
            }
        } catch {
            Write-Warning "  Endpoint $ep failed: $($_.Exception.Message)"
        }
    }
    if (-not $osmJson) {
        throw "All Overpass endpoints failed."
    }

    Write-Host "  Received $($osmJson.elements.Count) OSM elements."
    foreach ($el in $osmJson.elements) {
        if (-not $el.tags -or -not $el.tags.name) { continue }
        $name = ([string]$el.tags.name).Trim()
        if ($name.Length -lt 2) { continue }
        if ($name -match '\(historical\)|\(disused\)|\(site of\)') { continue }

        $latVal = if ($null -ne $el.lat) { [double]$el.lat } elseif ($el.center) { [double]$el.center.lat } else { continue }
        $lonVal = if ($null -ne $el.lon) { [double]$el.lon } elseif ($el.center) { [double]$el.center.lon } else { continue }

        $t = $el.tags
        $cat = -1
        $subType = ""
        if ($t.natural -in @('peak','volcano')) {
            $cat = 0
            if ($t.natural -eq 'volcano') { $subType = 'volcano' }
        } elseif ($t.natural -in @('hill','ridge')) {
            $cat = 1
            if ($t.natural -eq 'ridge') { $subType = 'ridge' }
        } elseif ($t.natural -in @('cape','headland','cliff')) {
            $cat = 2
            $subType = $t.natural
        } elseif ($t.place -in @('island','islet')) {
            $cat = 3
            if ($t.place -eq 'islet') { $subType = 'islet' }
        } elseif ($t.man_made -in @('lighthouse','breakwater') -or $t.historic -in @('fort','castle')) {
            $cat = 4
            if ($t.man_made -in @('lighthouse','breakwater')) { $subType = $t.man_made }
            elseif ($t.castle_type -eq 'stately') { $subType = 'stately house' }
            elseif ($t.historic) { $subType = $t.historic }
        } elseif ($t.natural -eq 'bay') {
            $cat = 5
        } elseif ($t.place -in @('village','town')) {
            $cat = 6
            $subType = $t.place
        }
        if ($cat -lt 0) { continue }

        $osmEle = [double]::NaN
        if ($t.ele) {
            $eleStr = ([string]$t.ele).Trim() -replace ',', '.'
            if ($eleStr -match '(-?\d+(?:\.\d+)?)') {
                $parsed = [double]$Matches[1]
                if ($eleStr -match 'ft|feet') { $parsed = $parsed * 0.3048 }
                if ($parsed -ge -500 -and $parsed -le 9000) { $osmEle = $parsed }
            }
        }
        $osmProm = [double]::NaN
        if ($t.prominence) {
            $pStr = ([string]$t.prominence).Trim() -replace ',', '.'
            if ($pStr -match '(\d+(?:\.\d+)?)') { $osmProm = [double]$Matches[1] }
        }

        $wikiTitle = ""
        if ($t.wikipedia) {
            $wStr = ([string]$t.wikipedia).Trim()
            if ($wStr -match '^en:(.+)$') { $wikiTitle = $Matches[1].Trim() }
            elseif ($wStr -notmatch '^[a-z]{2,3}:') { $wikiTitle = $wStr }
        }
        $wikidataId = if ($t.wikidata -and ([string]$t.wikidata) -match '^Q\d+$') { ([string]$t.wikidata).Trim() } else { "" }
        $hasWiki = [bool]($wikiTitle -or $wikidataId)
        $isTown = ($t.place -eq 'town')

        $built = if ($t.start_date) { ([string]$t.start_date).Trim() } else { "" }
        # Physical tower/structure height above ground (adds onto DEM elevation)
        $structHeight = 0
        foreach ($hc in @($t.height, $t.'seamark:landmark:height')) {
            if ($hc -and ([string]$hc) -match '(\d+(?:\.\d+)?)') {
                $sh = [int][Math]::Round([double]$Matches[1])
                if ($sh -gt $structHeight -and $sh -le 1000) { $structHeight = $sh }
            }
        }
        # Seamark light focal elevation above sea level (MHW) — already includes cliff/base height
        $focalEle = 0
        foreach ($fc in @($t.'seamark:light:height', $t.'seamark:light:2:height', $t.'seamark:light:1:height')) {
            if ($fc -and ([string]$fc) -match '(\d+(?:\.\d+)?)') {
                $fe = [int][Math]::Round([double]$Matches[1])
                if ($fe -gt $focalEle -and $fe -le 1000) { $focalEle = $fe }
            }
        }
        $pop = 0
        if ($t.population -and ([string]$t.population) -match '(\d[\d,\.]*)') {
            $pClean = $Matches[1] -replace '[,\.]', ''
            [void][int]::TryParse($pClean, [ref]$pop)
        }
        $op = if ($t.operator) { ([string]$t.operator).Trim() } elseif ($t.'heritage:operator') { ([string]$t.'heritage:operator').Trim() } else { "" }
        $altName = if ($t.alt_name -and ([string]$t.alt_name).Trim() -ne $name) { ([string]$t.alt_name).Trim() } else { "" }
        $osmDesc = if ($t.description) { ([string]$t.description).Trim() } else { "" }
        $isViewpoint = ($t.tourism -eq 'viewpoint')

        [void]$rawFeatures.Add([PSCustomObject]@{
            source       = 'osm'
            lat          = $latVal
            lon          = $lonVal
            ele          = $osmEle
            prom         = $osmProm
            cat          = $cat
            sub          = $subType
            name         = $name
            wiki         = $hasWiki
            wikiTitle    = $wikiTitle
            wikidata     = $wikidataId
            built        = $built
            structHeight = $structHeight
            focalEle     = $focalEle
            pop          = $pop
            op           = $op
            altName      = $altName
            desc         = $osmDesc
            viewpoint    = $isViewpoint
            isTown       = $isTown
        })
    }

    # 2/2 Download and merge GeoNames global dump (CC BY 4.0) - e.g. GB.zip or allCountries.zip
    $gnFile = if ($GeoNamesCountry -eq 'ALL') { 'allCountries' } else { $GeoNamesCountry.ToUpperInvariant() }
    $gnZipPath = Join-Path $rawDir "geonames_$gnFile.zip"
    if ($ForceRedownload -or -not (Test-Path $gnZipPath)) {
        Write-Host "2/2 Downloading GeoNames $gnFile.zip (CC BY 4.0)..."
        (New-Object System.Net.WebClient).DownloadFile("https://download.geonames.org/export/dump/$gnFile.zip", $gnZipPath)
    } else {
        Write-Host "2/2 Using cached GeoNames $gnFile.zip..."
    }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $gnZip = [System.IO.Compression.ZipFile]::OpenRead($gnZipPath)
    $gnEntry = $gnZip.GetEntry("$gnFile.txt")
    $gnSr = New-Object System.IO.StreamReader($gnEntry.Open(), [System.Text.Encoding]::UTF8)
    $gnCount = 0
    $gnPopMap = New-Object 'System.Collections.Generic.Dictionary[string,System.Collections.ArrayList]'
    $inv = [System.Globalization.CultureInfo]::InvariantCulture

    while (-not $gnSr.EndOfStream) {
        $line = $gnSr.ReadLine()
        $cols = $line.Split("`t")
        if ($cols.Length -lt 16) { continue }

        $latVal = 0.0; $lonVal = 0.0
        if (-not [double]::TryParse($cols[4], [System.Globalization.NumberStyles]::Float, $inv, [ref]$latVal)) { continue }
        if ($latVal -lt $MinLat -or $latVal -gt $MaxLat) { continue }
        if (-not [double]::TryParse($cols[5], [System.Globalization.NumberStyles]::Float, $inv, [ref]$lonVal)) { continue }
        if ($lonVal -lt $MinLon -or $lonVal -gt $MaxLon) { continue }

        $fClass = $cols[6]
        $fCode = $cols[7]

        # Index populated-place populations so villages/towns get accurate population figures
        if ($fClass -eq 'P') {
            $pVal = 0
            if ($cols[14] -and [int]::TryParse($cols[14], [ref]$pVal) -and $pVal -gt 0) {
                $pNorm = Normalize-FeatureName $cols[1]
                if ($pNorm) {
                    if (-not $gnPopMap.ContainsKey($pNorm)) { $gnPopMap[$pNorm] = New-Object System.Collections.ArrayList }
                    [void]$gnPopMap[$pNorm].Add(@($latVal, $lonVal, $pVal))
                }
            }
            continue
        }

        $cat = -1
        $subType = ""
        if ($fClass -eq 'T') {
            if ($fCode -in @('PK','PKS','MT','MTS','VLC')) {
                $cat = 0
                if ($fCode -eq 'VLC') { $subType = 'volcano' }
            } elseif ($fCode -in @('HLL','HLLS','RDGE','SPUR','KNL','UPLD','MESA','MND')) {
                $cat = 1
                if ($fCode -in @('RDGE','SPUR')) { $subType = 'ridge' }
            } elseif ($fCode -in @('CAPE','HDLD','PT','PROM','CLF','BLF','PEN','SPIT')) {
                $cat = 2
                $subType = switch ($fCode) {
                    'CAPE' { 'cape' }
                    'CLF'  { 'cliff' }
                    'BLF'  { 'cliff' }
                    'PT'   { 'point' }
                    default { 'headland' }
                }
            } elseif ($fCode -in @('ISL','ISLS')) {
                $cat = 3
            }
        } elseif ($fClass -eq 'S' -and $fCode -in @('LTHSE','BRKW','FT','CSTL')) {
            $cat = 4
            $subType = switch ($fCode) {
                'LTHSE' { 'lighthouse' }
                'BRKW'  { 'breakwater' }
                'FT'    { 'fort' }
                'CSTL'  { 'castle' }
            }
        } elseif ($fClass -eq 'H' -and $fCode -in @('BAY','BAYS')) {
            $cat = 5
        }
        if ($cat -lt 0) { continue }

        $name = $cols[1].Trim()
        if ($name.Length -lt 2) { continue }
        if ($name -match '\(historical\)|\(disused\)|\(ruins\)') { continue }

        $gnEle = [double]::NaN
        $parsedEle = 0.0
        if ($cols[15] -and [double]::TryParse($cols[15], [System.Globalization.NumberStyles]::Float, $inv, [ref]$parsedEle)) {
            if ($parsedEle -ge -500 -and $parsedEle -le 9000) { $gnEle = $parsedEle }
        }

        $gnCount++
        [void]$rawFeatures.Add([PSCustomObject]@{
            source       = 'geonames'
            lat          = $latVal
            lon          = $lonVal
            ele          = $gnEle
            prom         = [double]::NaN
            cat          = $cat
            sub          = $subType
            name         = $name
            wiki         = $false
            wikiTitle    = ""
            wikidata     = ""
            built        = ""
            structHeight = 0
            focalEle     = 0
            pop          = 0
            op           = ""
            altName      = ""
            desc         = ""
            viewpoint    = $false
            isTown       = $false
        })
    }
    $gnSr.Close()
    $gnZip.Dispose()
    Write-Host "  Extracted $gnCount GeoNames terrain/coastal features ($($gnPopMap.Count) populated places indexed). Deduplicating..."

    # Deduplicate overlapping OSM + GeoNames features (within ~750m with matching normalized name,
    # plus lighthouse alias collapsing like "Eddystone Rocks Light" -> "Eddystone Lighthouse" within 400m)
    $deduped = New-Object System.Collections.ArrayList
    $nameIndex = New-Object 'System.Collections.Generic.Dictionary[string,System.Collections.ArrayList]'
    $lighthouseIndex = New-Object System.Collections.ArrayList

    foreach ($f in $rawFeatures) {
        $norm = Normalize-FeatureName $f.name
        if (-not $norm) { continue }

        $matched = $null
        if ($nameIndex.ContainsKey($norm)) {
            foreach ($cand in $nameIndex[$norm]) {
                $dLat = ($f.lat - $cand.lat) * 111.32
                $dLon = ($f.lon - $cand.lon) * 111.32 * [Math]::Cos($f.lat * [Math]::PI / 180.0)
                if ([Math]::Sqrt($dLat * $dLat + $dLon * $dLon) -lt 0.75) {
                    $matched = $cand
                    break
                }
            }
        }

        # Collapse GeoNames "... Light" aliases onto an existing OSM "... Lighthouse" at the exact same spot
        if (-not $matched -and $f.sub -eq 'lighthouse') {
            foreach ($lh in $lighthouseIndex) {
                $dLat = ($f.lat - $lh.lat) * 111.32
                $dLon = ($f.lon - $lh.lon) * 111.32 * [Math]::Cos($f.lat * [Math]::PI / 180.0)
                if ([Math]::Sqrt($dLat * $dLat + $dLon * $dLon) -lt 0.35) {
                    $matched = $lh
                    break
                }
            }
        }

        if ($matched) {
            if ([double]::IsNaN($matched.ele) -and -not [double]::IsNaN($f.ele)) { $matched.ele = $f.ele }
            if ($f.cat -lt $matched.cat) { $matched.cat = $f.cat }
            if (-not $matched.sub -and $f.sub) { $matched.sub = $f.sub }
            if ($f.wiki) { $matched.wiki = $true }
            if (-not $matched.wikiTitle -and $f.wikiTitle) { $matched.wikiTitle = $f.wikiTitle }
            if (-not $matched.wikidata -and $f.wikidata) { $matched.wikidata = $f.wikidata }
            if (-not $matched.built -and $f.built) { $matched.built = $f.built }
            if ($f.structHeight -gt $matched.structHeight) { $matched.structHeight = $f.structHeight }
            if ($matched.pop -eq 0 -and $f.pop -gt 0) { $matched.pop = $f.pop }
            if (-not $matched.op -and $f.op) { $matched.op = $f.op }
            if (-not $matched.altName -and $f.altName) { $matched.altName = $f.altName }
            if (-not $matched.desc -and $f.desc) { $matched.desc = $f.desc }
            continue
        }

        # Attach GeoNames population to OSM towns/villages if missing
        if ($f.cat -eq 6 -and $f.pop -eq 0 -and $gnPopMap.ContainsKey($norm)) {
            foreach ($pr in $gnPopMap[$norm]) {
                $dLat = ($f.lat - $pr[0]) * 111.32
                $dLon = ($f.lon - $pr[1]) * 111.32 * [Math]::Cos($f.lat * [Math]::PI / 180.0)
                if ([Math]::Sqrt($dLat * $dLat + $dLon * $dLon) -lt 2.0) {
                    $f.pop = [int]$pr[2]
                    break
                }
            }
        }

        [void]$deduped.Add($f)
        if ($f.sub -eq 'lighthouse') { [void]$lighthouseIndex.Add($f) }
        if (-not $nameIndex.ContainsKey($norm)) {
            $nameIndex[$norm] = New-Object System.Collections.ArrayList
        }
        [void]$nameIndex[$norm].Add($f)
    }

    # 3/3 Batch-enrich offline 1-sentence descriptions from Wikidata & Wikipedia (cached locally)
    $wikiCachePath = Join-Path $rawDir "wiki_cache.json"
    $wdCache = @{}
    $wpCache = @{}
    if (Test-Path $wikiCachePath) {
        try {
            $cachedObj = Get-Content $wikiCachePath -Raw | ConvertFrom-Json
            if ($cachedObj.wd) { foreach ($p in $cachedObj.wd.PSObject.Properties) { $wdCache[$p.Name] = $p.Value } }
            if ($cachedObj.wp) { foreach ($p in $cachedObj.wp.PSObject.Properties) { $wpCache[$p.Name] = [string]$p.Value } }
        } catch { }
    }

    $uaHeaders = @{ 'User-Agent' = 'PeakMatcher-OfflineBuilder/3.0 (https://github.com/peakmatcher; educational terrain PWA)'; 'Accept' = 'application/json' }

    # Step 3a: Resolve Wikidata Q-IDs (50 per batch) -> enwiki title + short description
    $needWd = New-Object System.Collections.Generic.HashSet[string]
    foreach ($f in $deduped) {
        if ($f.wikidata -and -not $wdCache.ContainsKey($f.wikidata)) {
            [void]$needWd.Add($f.wikidata)
        }
    }
    $needWdArr = @($needWd)
    if ($needWdArr.Count -gt 0) {
        Write-Host "3/3 Resolving $($needWdArr.Count) Wikidata IDs for Wikipedia titles & descriptions..."
        for ($i = 0; $i -lt $needWdArr.Count; $i += 50) {
            $end = [Math]::Min($needWdArr.Count - 1, $i + 49)
            $batch = $needWdArr[$i..$end]
            $idsParam = $batch -join '|'
            try {
                $wdUrl = "https://www.wikidata.org/w/api.php?action=wbgetentities&ids=$idsParam&props=descriptions|sitelinks&languages=en&sitefilter=enwiki&format=json"
                $wdResp = Invoke-RestMethod -Uri $wdUrl -Headers $uaHeaders -TimeoutSec 30
                if ($wdResp -and $wdResp.entities) {
                    foreach ($qid in $batch) {
                        $ent = $wdResp.entities.$qid
                        $wTitle = ""
                        $wDesc = ""
                        if ($ent -and $ent.sitelinks -and $ent.sitelinks.enwiki) { $wTitle = [string]$ent.sitelinks.enwiki.title }
                        if ($ent -and $ent.descriptions -and $ent.descriptions.en) { $wDesc = [string]$ent.descriptions.en.value }
                        $wdCache[$qid] = [PSCustomObject]@{ t = $wTitle; d = $wDesc }
                    }
                }
            } catch {
                Write-Warning "  Wikidata batch $i failed: $($_.Exception.Message)"
            }
            Start-Sleep -Milliseconds 120
        }
    }

    # Apply resolved enwiki titles from Wikidata onto features
    foreach ($f in $deduped) {
        if ($f.wikidata -and $wdCache.ContainsKey($f.wikidata)) {
            $wdEntry = $wdCache[$f.wikidata]
            if (-not $f.wikiTitle -and $wdEntry.t) { $f.wikiTitle = [string]$wdEntry.t }
            if (-not $f.desc -and $wdEntry.d) { $f.desc = [string]$wdEntry.d }
        }
    }

    # Step 3b: Fetch crisp 1-sentence Wikipedia extracts (20 per batch; MediaWiki extracts limit = 20 per query)
    $needWp = New-Object System.Collections.Generic.HashSet[string]
    foreach ($f in $deduped) {
        if ($f.wikiTitle -and -not $wpCache.ContainsKey($f.wikiTitle)) {
            [void]$needWp.Add($f.wikiTitle)
        }
    }
    $needWpArr = @($needWp)
    if ($needWpArr.Count -gt 0) {
        Write-Host "    Fetching 1-sentence Wikipedia extracts for $($needWpArr.Count) articles..."
        for ($i = 0; $i -lt $needWpArr.Count; $i += 20) {
            $end = [Math]::Min($needWpArr.Count - 1, $i + 19)
            $batch = $needWpArr[$i..$end]
            $titlesParam = [System.Uri]::EscapeDataString(($batch -join '|'))
            try {
                $wpUrl = "https://en.wikipedia.org/w/api.php?action=query&prop=extracts&exsentences=1&exintro=1&explaintext=1&redirects=1&format=json&titles=$titlesParam"
                $wpResp = Invoke-RestMethod -Uri $wpUrl -Headers $uaHeaders -TimeoutSec 30
                $titleMap = @{}
                if ($wpResp -and $wpResp.query) {
                    if ($wpResp.query.normalized) {
                        foreach ($n in $wpResp.query.normalized) { $titleMap[$n.from] = $n.to }
                    }
                    if ($wpResp.query.redirects) {
                        foreach ($r in $wpResp.query.redirects) { $titleMap[$r.from] = $r.to }
                    }
                    $extractByTitle = @{}
                    if ($wpResp.query.pages) {
                        foreach ($pgProp in $wpResp.query.pages.PSObject.Properties) {
                            $pg = $pgProp.Value
                            if ($pg.title -and $pg.extract) {
                                $ex = ([string]$pg.extract).Trim() -replace '\s+', ' '
                                # Cleanly shorten if overly long
                                if ($ex.Length -gt 210) {
                                    $cut = $ex.LastIndexOf(' ', 205)
                                    if ($cut -gt 120) { $ex = $ex.Substring(0, $cut) + '...' }
                                }
                                $extractByTitle[[string]$pg.title] = $ex
                            }
                        }
                    }
                    foreach ($origTitle in $batch) {
                        $cur = $origTitle
                        for ($hop = 0; $hop -lt 3; $hop++) {
                            if ($titleMap.ContainsKey($cur)) { $cur = $titleMap[$cur] } else { break }
                        }
                        if ($extractByTitle.ContainsKey($cur)) {
                            $wpCache[$origTitle] = $extractByTitle[$cur]
                        } else {
                            $wpCache[$origTitle] = ""
                        }
                    }
                }
            } catch {
                Write-Warning "  Wikipedia batch $i failed: $($_.Exception.Message)"
            }
            Start-Sleep -Milliseconds 120
        }
    }

    # Save local wiki cache for instant future rebuilds
    try {
        @{ wd = $wdCache; wp = $wpCache } | ConvertTo-Json -Depth 4 -Compress | Set-Content -Path $wikiCachePath -Encoding UTF8
    } catch { }

    Write-Host "  Merged into $($deduped.Count) unique features. Computing Copernicus DEM elevations & packing..."
    $peakList = New-Object System.Collections.ArrayList
    $withDescCount = 0

    foreach ($f in $deduped) {
        $stats = [PeakMatcherData.CogProcessor]::AnalyzePeakFromDems($loadedTiles, $f.lat, $f.lon)
        $demEle = $stats[0]
        $relief = $stats[1]
        $dominance = $stats[2]

        $finalEle = if (-not [double]::IsNaN($f.ele)) {
            if (-not [double]::IsNaN($demEle) -and $demEle -gt $f.ele -and $f.cat -in @(1,2,3)) { $demEle } else { $f.ele }
        } elseif (-not [double]::IsNaN($demEle)) {
            $demEle
        } else {
            continue
        }
        if ($finalEle -lt 0) { $finalEle = 0 }
        # For lighthouses & towers, include physical tower height above base terrain/sea level,
        # or seamark focal elevation above sea level (without double-counting cliff DEM height).
        if ($f.cat -eq 4) {
            if ($f.structHeight -gt 0) {
                $baseEle = if (-not [double]::IsNaN($demEle)) { [Math]::Max(0.0, $demEle) } else { 0.0 }
                $topEle = $baseEle + $f.structHeight
                if ($topEle -gt $finalEle) { $finalEle = $topEle }
            }
            if ($f.focalEle -gt $finalEle) { $finalEle = $f.focalEle }
        }

        $promScore = if (-not [double]::IsNaN($f.prom)) { $f.prom * 1.5 } else { $relief * 0.7 + [Math]::Max(-50.0, $dominance) * 1.0 }
        $wikiBonus = if ($f.wiki) { 75.0 } else { 0.0 }

        $catBase = switch ($f.cat) {
            0 { 110.0 }
            1 { 85.0 }
            2 { 135.0 }
            3 { 140.0 }
            4 { if ($f.sub -eq 'lighthouse') { 170.0 } else { 115.0 } }
            5 { 65.0 }
            6 { if ($f.isTown) { 105.0 } else { 60.0 } }
            default { 50.0 }
        }

        $importance = [Math]::Round([Math]::Max(10.0, $catBase + $finalEle * 0.45 + $promScore + $wikiBonus), 1)

        # Pick richest offline description: Wikipedia 1-sentence extract > OSM description > Wikidata description
        $finalDesc = ""
        if ($f.wikiTitle -and $wpCache.ContainsKey($f.wikiTitle) -and $wpCache[$f.wikiTitle]) {
            $finalDesc = $wpCache[$f.wikiTitle]
        } elseif ($f.desc) {
            $finalDesc = $f.desc
            if ($finalDesc.Length -gt 0) {
                $finalDesc = $finalDesc.Substring(0, 1).ToUpper() + $finalDesc.Substring(1)
            }
        }
        if ($finalDesc) { $withDescCount++ }

        [void]$peakList.Add([PSCustomObject]@{
            lat          = [Math]::Round($f.lat, 5)
            lon          = [Math]::Round($f.lon, 5)
            ele          = [int][Math]::Round($finalEle)
            imp          = $importance
            cat          = [int]$f.cat
            name         = $f.name
            sub          = $f.sub
            built        = $f.built
            structHeight = $f.structHeight
            pop          = $f.pop
            op           = $f.op
            altName      = $f.altName
            wikiTitle    = $f.wikiTitle
            desc         = $finalDesc
            viewpoint    = $f.viewpoint
        })
    }

    # Sort descending by importance
    $sortedPeaks = @($peakList | Sort-Object -Property imp -Descending)
    $peakCount = $sortedPeaks.Count

    function Escape-JsonStr([string]$s) {
        if (-not $s) { return "" }
        return $s.Replace('\', '\\').Replace('"', '\"').Replace("`r", '').Replace("`n", ' ').Replace("`t", ' ')
    }

    # Serialize compact v3 JSON: [[lat, lon, ele, imp, cat, "name", {meta?}], ...]
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('{"schema":"peakmatcher-peaks-v3","source":"OpenStreetMap (ODbL) + GeoNames (CC BY 4.0) + Wikipedia/Wikidata (CC BY-SA 4.0) + Copernicus DEM GLO-30","fields":["lat","lon","ele","importance","cat","name","meta"],"categories":["peak","hill","headland","island","landmark","bay","village"],"bbox":[')
    [void]$sb.Append("$MinLat,$MinLon,$MaxLat,$MaxLon")
    [void]$sb.Append('],"count":')
    [void]$sb.Append($peakCount)
    [void]$sb.Append(',"peaks":[')
    for ($i = 0; $i -lt $peakCount; $i++) {
        if ($i -gt 0) { [void]$sb.Append(',') }
        $pk = $sortedPeaks[$i]
        $escName = Escape-JsonStr $pk.name
        [void]$sb.Append('[' + $pk.lat.ToString($inv) + ',' + $pk.lon.ToString($inv) + ',' + $pk.ele.ToString($inv) + ',' + $pk.imp.ToString($inv) + ',' + $pk.cat.ToString($inv) + ',"' + $escName + '"')

        # Optional compact meta object (only emit fields that exist!)
        $mParts = New-Object System.Collections.Generic.List[string]
        if ($pk.sub) { $mParts.Add('"s":"' + (Escape-JsonStr $pk.sub) + '"') }
        if ($pk.built) { $mParts.Add('"b":"' + (Escape-JsonStr $pk.built) + '"') }
        if ($pk.structHeight -gt 0) { $mParts.Add('"h":' + $pk.structHeight.ToString($inv)) }
        if ($pk.pop -gt 0) { $mParts.Add('"p":' + $pk.pop.ToString($inv)) }
        if ($pk.op) { $mParts.Add('"o":"' + (Escape-JsonStr $pk.op) + '"') }
        if ($pk.altName) { $mParts.Add('"a":"' + (Escape-JsonStr $pk.altName) + '"') }
        if ($pk.viewpoint) { $mParts.Add('"v":1') }
        if ($pk.wikiTitle) { $mParts.Add('"w":"' + (Escape-JsonStr $pk.wikiTitle) + '"') }
        if ($pk.desc) { $mParts.Add('"d":"' + (Escape-JsonStr $pk.desc) + '"') }

        if ($mParts.Count -gt 0) {
            [void]$sb.Append(',{' + ($mParts -join ',') + '}')
        }
        [void]$sb.Append(']')
    }
    [void]$sb.Append(']}')
    $jsonText = $sb.ToString()
    $jsonBytes = [System.Text.Encoding]::UTF8.GetBytes($jsonText)
    $msPeaks = New-Object System.IO.MemoryStream
    $gz = New-Object System.IO.Compression.GZipStream($msPeaks, [System.IO.Compression.CompressionLevel]::Optimal, $true)
    $gz.Write($jsonBytes, 0, $jsonBytes.Length)
    $gz.Dispose()
    $outPeakBytes = $msPeaks.ToArray()
    $msPeaks.Dispose()
    [System.IO.File]::WriteAllBytes($peaksGzPath, $outPeakBytes)
    $peaksBytes = $outPeakBytes.Length
    Write-Host ("Packed {0} named features ({1} with offline descriptions) into {2:N1} KB ({3})" -f $peakCount, $withDescCount, ($peaksBytes / 1KB), $peaksGzPath)
}

# Build regional pack catalog (supports multi-pack selective download + shared tile deduplication)
$tileMap = @{}
foreach ($mt in $manifestTiles) { $tileMap[$mt.id] = $mt }

$packs = @()
# If Devon core tiles exist, expose a compact mobile-friendly Core pack alongside the full region pack
$coreIds = @('N50W005', 'N50W004') | Where-Object { $tileMap.ContainsKey($_) }
if ($coreIds.Count -eq 2 -and $manifestTiles.Count -gt 2) {
    $coreBytes = $peaksBytes
    foreach ($cid in $coreIds) { $coreBytes += $tileMap[$cid].bytes }
    $packs += [ordered]@{
        id          = "plymouth-dartmoor"
        name        = "Plymouth & Dartmoor Core"
        description = "Plymouth Sound, Dartmoor, South Hams, Torbay & Exeter (30m)"
        tileIds     = $coreIds
        bytes       = $coreBytes
        recommended = $false
    }
}
$packs += [ordered]@{
    id          = "region-full"
    name        = $RegionName
    description = "Full 30m terrain & horizon coverage across all $($manifestTiles.Count) tiles + $peakCount features"
    tileIds     = @($manifestTiles | ForEach-Object { $_.id })
    bytes       = $totalDemBytes + $peaksBytes
    recommended = $true
}

# Write global tile & pack manifest (v2, backwards-compatible with v1)
$manifest = [ordered]@{
    schema       = "peakmatcher-manifest-v2"
    generatedUtc = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    region       = $RegionName
    demSource    = "Copernicus DEM GLO-30 (ESA/Airbus)"
    peaksSource  = "OpenStreetMap (ODbL) + GeoNames (CC BY 4.0) + Wikipedia/Wikidata (CC BY-SA 4.0)"
    downsample   = $Downsample
    bbox         = [ordered]@{ minLat = $MinLat; maxLat = $MaxLat; minLon = $MinLon; maxLon = $MaxLon }
    peaks        = [ordered]@{ file = "data/peaks.json.gz"; count = $peakCount; bytes = $peaksBytes }
    packs        = $packs
    tiles        = $manifestTiles
    totalBytes   = $totalDemBytes + $peaksBytes
}

$manifestPath = Join-Path $OutDir "manifest.json"
$manifest | ConvertTo-Json -Depth 5 | Set-Content -Path $manifestPath -Encoding UTF8

Write-Host ""
Write-Host "=== Build Complete ==="
Write-Host "Manifest: $manifestPath"
Write-Host ("Total Offline Datastore: {0:N2} MB ({1} DEM tiles + {2} peaks)" -f (($totalDemBytes + $peaksBytes) / 1MB), $manifestTiles.Count, $peakCount)
