// Regenerates public/world.json from Natural Earth 110m land (public domain).
//
//   curl -o ne_110m_land.geojson \
//     https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_110m_land.geojson
//   node scripts/build-world.mjs ne_110m_land.geojson public/world.json
//
// The globe draws at roughly 300 px across, so a tenth of a degree (about 11 km
// at the equator) is already finer than one pixel. Rounding there and running
// Ramer-Douglas-Peucker at a 0.35-degree tolerance keeps the coastlines legible
// and the file small enough to ship with the page.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const [source, destination = fileURLToPath(new URL('../public/world.json', import.meta.url))] = process.argv.slice(2);
if (!source) {
  console.error('Usage: node scripts/build-world.mjs <ne_110m_land.geojson> [out.json]');
  process.exit(1);
}

const tolerance = 0.35;
const minimumArea = 0.8;
const minimumPoints = 4;

function squaredSegmentDistance(point, start, end) {
  let x = start[0];
  let y = start[1];
  let dx = end[0] - x;
  let dy = end[1] - y;
  if (dx !== 0 || dy !== 0) {
    const t = ((point[0] - x) * dx + (point[1] - y) * dy) / (dx * dx + dy * dy);
    if (t > 1) { x = end[0]; y = end[1]; }
    else if (t > 0) { x += dx * t; y += dy * t; }
  }
  dx = point[0] - x;
  dy = point[1] - y;
  return dx * dx + dy * dy;
}

// Iterative Douglas-Peucker: a recursive version blows the stack on the longest
// coastline rings.
function simplify(points, epsilon) {
  if (points.length < 3) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  const limit = epsilon * epsilon;
  while (stack.length) {
    const [first, last] = stack.pop();
    let farthest = -1;
    let distance = 0;
    for (let index = first + 1; index < last; index += 1) {
      const candidate = squaredSegmentDistance(points[index], points[first], points[last]);
      if (candidate > distance) { distance = candidate; farthest = index; }
    }
    if (farthest > 0 && distance > limit) {
      keep[farthest] = 1;
      stack.push([first, farthest], [farthest, last]);
    }
  }
  return points.filter((_, index) => keep[index]);
}

function ringArea(ring) {
  let area = 0;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index, index += 1) {
    area += (ring[previous][0] * ring[index][1]) - (ring[index][0] * ring[previous][1]);
  }
  return Math.abs(area / 2);
}

function cleanRing(ring) {
  const rounded = ring.map(([lon, lat]) => [Math.round(lon * 10) / 10, Math.round(lat * 10) / 10]);
  const unique = rounded.filter((point, index) => index === 0
    || point[0] !== rounded[index - 1][0] || point[1] !== rounded[index - 1][1]);
  if (unique.length > 1) {
    const first = unique[0];
    const last = unique[unique.length - 1];
    if (first[0] === last[0] && first[1] === last[1]) unique.pop();
  }
  return unique;
}

const geo = JSON.parse(await readFile(source, 'utf8'));
const rings = [];
let dropped = 0;
for (const feature of geo.features) {
  const { type, coordinates } = feature.geometry ?? {};
  const polygons = type === 'Polygon' ? [coordinates]
    : type === 'MultiPolygon' ? coordinates
      : [];
  for (const polygon of polygons) {
    // Exterior ring only. Lakes and holes are invisible at this size and would
    // force even-odd filling for no visual gain.
    const exterior = polygon[0];
    if (!exterior || ringArea(exterior) < minimumArea) { dropped += 1; continue; }
    const simplified = cleanRing(simplify(exterior, tolerance));
    if (simplified.length < minimumPoints) { dropped += 1; continue; }
    rings.push(simplified);
  }
}

const payload = {
  source: 'Natural Earth 110m land (public domain, naturalearthdata.com)',
  detail: `simplified at ${tolerance} degrees, coordinates rounded to 0.1 degrees`,
  rings,
};
const json = JSON.stringify(payload);
await writeFile(destination, json);
console.log(`world.json: ${rings.length} rings, ${json.length} bytes (${dropped} rings dropped as too small)`);
