# Speed Limit NL

The speed limit of the road you are on, on the BMW iDrive 7 (MGU) instrument cluster and head-up display.
A fork of [hexlay/idrive7-speed-limit](https://github.com/hexlay/idrive7-speed-limit) (GPL-3.0), made for the
Netherlands:

- **bundled Netherlands map pack** from OpenStreetMap (no country download needed);
- **live matrix signs on Dutch motorways**: the values shown by the matrixborden above the lanes, from NDW's open
  feed, which OpenStreetMap cannot know.

Read-only: it subscribes to the car's position, speed and power state, draws the sign through `cluster-render` and
nothing else. On the HUD the sign steps aside while the car's own route guidance is there (the turn arrows and the
lane to use), and comes back a few seconds after it goes: otherwise the sign, holding the HUD's slot, would park
BMW's guidance behind it.

## Install (MGU Store)

1. In the car, **MGU Store > Sources > Add source**, enter `andreidemeshev-hub/nl-speed-limit`, channel **Releases**.
2. **cluster-render** must be installed (it ships with Maps on cluster from `robertnisipeanu/idrive-apps`).
3. Install **Speed Limit NL**.

## How the limit is decided

1. **Static limit** — the OSM pack (`netherlands.pack`, built with `kit/tools/pack_sli.py`): road class, maxspeed tags,
   legal defaults when a road has no `maxspeed` tag (living 15, urban 50, rural 80, motorway 100 km/h).
   **Time of day**: a `maxspeed:conditional` that is only a time window (`130 @ (19:00-06:00)` — most Dutch motorways)
   is stored in the pack's `COND` section and used while the Dutch local time is inside the window; the head unit
   runs on UTC, so the app converts to Europe/Amsterdam itself (winter +1, summer +2).
2. **Live matrix signs (NDW)** — on the A/N roads that have matrix signs:
   - NDW publishes every sign's current picture: `https://opendata.ndw.nu/Matrixsignaalinformatie.xml.gz`
     (CC0, no key, updated every minute). Signs are located only by road, carriageway, lane and kilometrage.
   - NDW's monthly shapefile (`ndw_msi_shapefiles_latest.zip`) gives the coordinates of the very same signs
     (`<sign_id>` uuid). `tools/build_msi.py` turns it into `apps/speed_limit/data/msi.json.gz`
     (18 293 signs, 6 363 gantries, 53 roads).
   - The app finds the carriageway the car is on (nearest gantry-to-gantry segment), interpolates the kilometrage,
     takes the last gantry passed (R = km counts up, L = km counts down) and reads its current display:
     the most common `speedlimit` among the open lanes (a tie takes the lower one); `blank` / `lane_open` means
     the road's normal limit applies.
   - **Lane by lane**: the feed gives every lane of the gantry its own sign, and NDW numbers lanes from the left.
     When the lanes differ or one is closed, the app's page says so (`lanes from left 1:80 2:80 3:50`), and the
     cluster sign keeps showing the value of most lanes.
   - The feed is fetched at most every 90 s while the car is on a matrix road, cached on the head unit; a snapshot
     older than 5 minutes is never used (the map's limit shows instead).
   - Setting **Live matrix signs (NDW)**: On / Off.

The matrix value wins over the map while it is shown; the app's page says where the limit came from
(`(live matrix sign A12 km 42.1)`).

## Limits and honesty

- The matrix layer covers fixed matrix signs on the main network (A/N roads). Temporary speed limits from roadworks
  (`tijdelijke_verkeersmaatregelen_maximum_snelheden`) and traffic lights (iVRI) are not read.
- OSM limits can be wrong or out of date, and a matrix gantry can be misread while merging or on a side carriageway;
  behaviour near interchanges is best effort. Always follow the signs on the road.
- Not tested in the car yet as of this version.

## Development and credits

- Upstream app and kit: [hexlay/idrive7-speed-limit](https://github.com/hexlay/idrive7-speed-limit),
  [cauliflowermossgrape/idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps) (MIT kit).
- `apps/speed_limit/ndw.js`, `tools/build_msi.py`, `tools/test_ndw.js` and the `ndw` integration in `main.js` are new
  in this fork.
- `tools/build_msi.py ndw_msi_shapefiles_latest.zip apps/speed_limit/data/msi.json.gz` rebuilds the sign table.
- Licence: GPL-3.0 (app), MIT (kit), as upstream.

## Releasing and rolling back

Build and publish (version in `apps/speed_limit/app.json`, `dist/catalog` is the store index):

```sh
python3 kit/tools/build.py --no-sdk speed_limit
SHA=$(git rev-parse HEAD); python3 kit/tools/build_catalog.py speed_limit \
  --artifact dist/speed_limit@<ver>.tgz --repo andreidemeshev-hub/nl-speed-limit \
  --tag speed_limit@<ver> --out dist/catalog --commit $SHA
# GitHub release <tag speed_limit@<ver>> with speed_limit@<ver>.tgz; then replace catalog.json
# (and speed_limit.png) in the `catalog` release; in the car: mgu-updaterd install speed_limit
```

The car's updater installs only the newest version in the catalog, so a rollback is a new release
built from the old code: `git revert <sha>` (or `git checkout <sha> -- apps/ kit/ tools/ README.md`),
raise `version` in `apps/speed_limit/app.json` above the broken one, build, publish, install.
The car keeps a backup of the previous install in `/var/opt/mgu-deploy/backups/<timestamp>-install`.

The `maps` release holds `maps.json` and the `*.pack.gz` packs for the in-app country/update list
(schema 1; see `kit/tools/build_maps.py`). Removing that release only makes the map check log a warning.
