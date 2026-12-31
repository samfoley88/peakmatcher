# PeakMatcher

A mobile-first, 100% offline-capable Single Page Web App (SPWA) that renders minimalist 2D topographic horizons and labels nearby peaks, hills, headlands, islands, bays, villages, and coastal landmarks synced with your phone's compass.

## Features
- **Offline-first IndexedDB datastore:** Pre-packed 30m Copernicus DEM GLO-30 terrain tiles + merged OpenStreetMap & GeoNames named features + offline 1-sentence Wikipedia/Wikidata summaries.
- **Real 360° horizon raymarching (Web Worker):** 8 depth-shaded silhouette layers with Earth curvature + atmospheric refraction and strict line-of-sight occlusion.
- **Elevation-based Auto distance:** Computes your theoretical clear-air horizon from your elevation above sea level (`Auto`), with 1-tap range overrides (`5 / 10 / 20 / 40 / 95 km`).
- **Relative vertical scaling (`Rel`):** Automatically scales gentle coastal and moorland relief to span ≥25% of the screen cleanly (toggleable back to `1×` true optical scale).
- **Compass-synced horizontal panning:** Tilt-compensated horizontal heading across natural handheld postures with drag-to-calibrate offset nudging.
- **Tap any feature:** View sub-type, elevation & relative height, facts, offline summary, Wikipedia link, and native Android `geo:` Maps chooser link.

## Building Terrain Packs for Any Region Globally
Run `scripts/build-data.ps1` with any bounding box on Earth (example for Whole UK at ~60m):
```powershell
.\scripts\build-data.ps1 -RegionName "United Kingdom" -MinLat 49 -MaxLat 61 -MinLon -9 -MaxLon 2 -Downsample 2 -GeoNamesCountry "GB"
```

## Attribution
- Elevation: Copernicus DEM GLO-30 (ESA / Airbus)
- Named features: © OpenStreetMap contributors (ODbL) & GeoNames (CC BY 4.0)
- Offline summaries: Wikipedia & Wikidata (CC BY-SA 4.0)
