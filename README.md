# rest-stop

A single-file, no-dependency web app for finding what's ahead of you on the
interstate. Open `index.html`; there is nothing to build or serve.

It picks your corridor from GPS — heading included, so it knows which way is
"ahead" — and lists what's coming, in order, with the distance between each.
A map tab draws the interstate network with your corridor lit up.

## Layers

| Layer | Colour | Source |
| --- | --- | --- |
| Love's Travel Stop | Love's yellow, red hairline | embedded, `RAW` |
| Rest Area | blue | OpenStreetMap, `REST_RAW` |
| McDonald's | McDonald's red | OpenStreetMap, `MCD_RAW` |

Only Love's travel/truck stops are carried — Country Stores and Speedco service
centres are not in `RAW`. The lit corridor on the map is drawn in ink rather
than a brand colour, so that no route line ever shares a colour with a layer
sitting on top of it.

Each layer toggles from the map legend or the chips on the route header, and
the choice is remembered. A layer with no rows behind it renders nothing at
all — no chip, no legend entry — so an unpopulated table is a safe state.

## Refreshing the OpenStreetMap layers

`REST_RAW` and `MCD_RAW` are generated, not hand-maintained:

```sh
node tools/fetch-pois.mjs              # fetch and rewrite index.html in place
node tools/fetch-pois.mjs --dry        # fetch and report, write nothing
node tools/fetch-pois.mjs --self-test  # check the filter rules, no network
```

It needs outbound access to an Overpass endpoint (set `OVERPASS_URL` to point it
somewhere other than the default) and takes a few minutes — the US is walked as
a grid of boxes, because one nationwide query times out.

Two rules decide what lands in the tables, and both live in that script:

- **Rest areas** are `highway=rest_area` or `highway=services` within a quarter
  mile of an interstate carriageway. A welcome centre two miles away on a US
  highway is not an interstate rest area.
- **McDonald's** are measured from the *interchange*, not the pavement: within
  half a mile of an interstate `motorway_junction`. A store 400 ft from the
  centerline with no exit for six miles is no use to a driver, and one a half
  mile up the crossroad from an exit is exactly what people mean by "right off
  the interstate". The junction also supplies the exit number and the shield.

## Automation

| Workflow | Runs on | Does |
| --- | --- | --- |
| `ci.yml` | every push and PR | `--self-test` on the filter rules, then `tools/check.mjs` |
| `refresh-pois.yml` | Mondays and manual dispatch | regenerates the OSM tables, validates them, commits only if they moved |
| `refresh-pois.yml` | pushes that change the fetch script | `--smoke`: one interstate, a few seconds, writes nothing |

`tools/check.mjs` is the guard worth knowing about. The app is one file with no
build step and no server, so nothing else stands between a bad edit — or a bad
scrape — and a broken page on someone's phone. It parses the inline script,
checks the patch markers are intact, checks the palette arrays still line up,
and checks every row of every table: field count, coordinates inside the lower
48, two-letter states, interstate shields, no duplicate store numbers. Run it
on any copy:

```sh
node tools/check.mjs [path/to/index.html]
```

The full refresh is deliberately not on every push. Overpass is a community
service on a slot system, so the script asks as little of it as it can: the
spatial tests run server-side via `around`, no geometry crosses the wire, and
the work is scoped to the interstates the app's own Love's stops sit on, since
a rest area on a road with no travel stops has nowhere to appear. A push that
touches the script gets a one-interstate smoke run instead, which answers "does
the scraper still work" in seconds.

Set an `OVERPASS_URL` repository variable to point at a mirror. Note that the
weekly schedule only fires from the default branch.

Rest area and McDonald's data © OpenStreetMap contributors, [ODbL](https://www.openstreetmap.org/copyright).
Store data from loves.com.
