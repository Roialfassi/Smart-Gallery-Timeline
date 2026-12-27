'use strict';

/**
 * Builds the demo library in ./demo-photos/<Trip folder>/IMG_####.jpg from the photographs
 * in assets/demo. They are CC0 or public domain; assets/demo/photos.json names the
 * photographer and source of each.
 *
 * The dates, places and cameras written into them are made up to form five trips. They are
 * real EXIF tags, so that the demo goes through the same scan as anyone's photos.
 */

const fs = require('fs');
const path = require('path');
const piexif = require('piexifjs');

const ASSETS = path.resolve(__dirname, '..', 'assets', 'demo');
const OUT_ROOT = path.resolve(__dirname, '..', 'demo-photos');

const TRIPS = {
  paris: { folder: 'Paris France Spring 2024', make: 'Apple', model: 'iPhone 15 Pro', start: '2024-05-04' },
  italy: { folder: 'Rome Florence Italy Vacation 2023', make: 'Canon', model: 'Canon EOS R5', start: '2023-09-12' },
  tokyo: { folder: 'Tokyo Japan Adventure 2025', make: 'Sony', model: 'Sony A7 IV', start: '2025-03-21' },
  california: { folder: 'California Road Trip USA 2024', make: 'Nikon', model: 'Nikon Z6', start: '2024-07-08' },
  london: { folder: 'London England Weekend 2022', make: 'Apple', model: 'iPhone 14', start: '2022-12-17' },
};

/** A few dozen metres around the place, the same on every run. */
const spread = (i, k) => ((i * k) % 11 - 5) * 0.00012;

function withExif(jpeg, { date, lat, lon, make, model }) {
  const stamp = date.toISOString().slice(0, 19).replace(/-/g, ':').replace('T', ' ');
  // piexifjs has no OffsetTimeOriginal; the scan works the time zone out from the place.
  const exif = piexif.dump({
    '0th': { [piexif.ImageIFD.Make]: make, [piexif.ImageIFD.Model]: model },
    Exif: { [piexif.ExifIFD.DateTimeOriginal]: stamp, [piexif.ExifIFD.DateTimeDigitized]: stamp },
    GPS: {
      [piexif.GPSIFD.GPSLatitudeRef]: lat >= 0 ? 'N' : 'S',
      [piexif.GPSIFD.GPSLatitude]: piexif.GPSHelper.degToDmsRational(Math.abs(lat)),
      [piexif.GPSIFD.GPSLongitudeRef]: lon >= 0 ? 'E' : 'W',
      [piexif.GPSIFD.GPSLongitude]: piexif.GPSHelper.degToDmsRational(Math.abs(lon)),
    },
  });
  return Buffer.from(piexif.insert(exif, jpeg.toString('binary')), 'binary');
}

function main() {
  const photos = JSON.parse(fs.readFileSync(path.join(ASSETS, 'photos.json'), 'utf8'));
  fs.rmSync(OUT_ROOT, { recursive: true, force: true });
  for (const [key, trip] of Object.entries(TRIPS)) {
    const dir = path.join(OUT_ROOT, trip.folder);
    fs.mkdirSync(dir, { recursive: true });
    const list = photos.filter((p) => p.trip === key);
    let day = 0;
    let inDay = 0;
    list.forEach((p, i) => {
      if (p.day !== day) { day = p.day; inDay = 0; }
      const date = new Date(Date.parse(`${trip.start}T09:40:00Z`) + (day - 1) * 86400000 + inDay++ * 83 * 60000);
      const jpeg = withExif(fs.readFileSync(path.join(ASSETS, p.file)), {
        ...trip, date, lat: p.lat + spread(i, 3), lon: p.lon + spread(i, 7),
      });
      fs.writeFileSync(path.join(dir, `IMG_${1000 + i}.jpg`), jpeg);
    });
    console.log(`  ${trip.folder}: ${list.length} photos`);
  }
  console.log(`\n${photos.length} demo photos in ${OUT_ROOT}`);
}

main();
