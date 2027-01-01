'use strict';

/**
 * How a story looks. The same settings draw the video (story-renderer.js) and, sent along with
 * each story, the preview in the page. Fonts are ones Windows has, with others to fall back on.
 *
 *   page       what lies around and behind photos: 'blur' and 'black' come from the photo's own
 *              option; a colour makes a page that every photo is laid on
 *   frame      share of the short side left free around a photo, and its white border
 *   zoom       how far the slow movement goes; 1 is none
 *   bars       share of the height covered at the top and the bottom, wide videos only
 *   grade      a slight change of the picture: [saturation, contrast]
 *   join       how scenes follow each other unless the user chose otherwise
 *   card       title cards: 'photo' over a blurred photo, 'low' over a clear one, 'page' on the page
 *   caption    'shade' over the photo, 'bar' beside a coloured line, 'below' on the page
 */
const SANS = 'Segoe UI, Arial, DejaVu Sans, sans-serif';
const THEMES = {
  classic: { name: 'Classic', about: 'Full-size photos, blurred edges, plain titles', page: null, frame: 0, border: 0, zoom: 1.08, bars: 0, grade: null, join: 'crossfade', card: 'photo', caption: 'shade', title: SANS, text: SANS, bold: true, ink: '#ffffff', soft: '#dfe6f0', accent: '#ffffff' },
  cinematic: { name: 'Cinematic', about: 'Wide picture, light titles, slow fades', page: null, frame: 0, border: 0, zoom: 1.11, bars: 0.105, grade: [0.92, 1.06], join: 'crossfade', card: 'photo', caption: 'shade', title: `Segoe UI Light, ${SANS}`, text: SANS, bold: false, spacing: 0.12, ink: '#ffffff', soft: '#cfd6df', accent: '#ffffff' },
  journal: { name: 'Travel journal', about: 'Photos laid on paper with handwritten notes', page: '#efe9dc', frame: 0.085, border: 0.014, zoom: 1.03, bars: 0, grade: null, join: 'slide', card: 'page', caption: 'below', title: `Segoe Print, Comic Sans MS, ${SANS}`, text: `Segoe Print, Comic Sans MS, ${SANS}`, bold: false, ink: '#33424d', soft: '#5d6b72', accent: '#b5533c' },
  minimal: { name: 'Minimal', about: 'White page, small words, nothing moves', page: '#ffffff', frame: 0.075, border: 0, zoom: 1, bars: 0, grade: null, join: 'crossfade', card: 'page', caption: 'below', title: `Segoe UI Semilight, ${SANS}`, text: SANS, bold: false, ink: '#16191d', soft: '#6b737c', accent: '#16191d' },
  documentary: { name: 'Documentary', about: 'Titles low on the photo, clear cuts', page: null, frame: 0, border: 0, zoom: 1.06, bars: 0, grade: [0.96, 1.03], join: 'cut', card: 'low', caption: 'bar', title: `Bahnschrift SemiBold Condensed, Bahnschrift, ${SANS}`, text: SANS, bold: true, ink: '#ffffff', soft: '#e2e6ea', accent: '#f0b429' },
  family: { name: 'Family memories', about: 'Warm page, framed photos, friendly titles', page: '#f6d9c4', frame: 0.06, border: 0.02, zoom: 1.04, bars: 0, grade: [1.05, 1], join: 'crossfade', card: 'page', caption: 'below', title: `Georgia, Times New Roman, serif`, text: SANS, bold: true, ink: '#5b2f2a', soft: '#805347', accent: '#c4573f' },
};
const NAMES = Object.keys(THEMES);
const themeOf = (name) => THEMES[name] || THEMES.classic;

/** What a finished video is for: its size on screen and how much is kept of the picture. */
const PRESETS = {
  small: { name: 'Small, to send', quality: '720p', crf: 27, bits: 0.55 },
  standard: { name: 'Standard', quality: '720p', crf: 20, bits: 1 },
  high: { name: 'High, for a TV', quality: '1080p', crf: 20, bits: 1 },
  best: { name: 'Best, to keep', quality: '1080p', crf: 16, bits: 1.7 },
};

module.exports = { THEMES, NAMES, themeOf, PRESETS };
