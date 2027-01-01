'use strict';

/**
 * How far a photo's date can be trusted, by its `date_source`. From the file: 'exif',
 * 'exif-modified', 'filename' and 'file'. From the user: 'user' (the time of day is real),
 * 'user-day', 'user-month' and 'user-year' (only that much is known; the rest is filled in so
 * that photos keep their order), and 'user-none' (the date is known to be wrong).
 */

const COARSE = { 'user-month': 'month', 'user-year': 'year' };

/** 'month' or 'year' when no more than that is known, else null. */
const coarse = (source) => COARSE[source] || null;

/** Whether the time of day is of the picture. A file's own date often only says when it was copied. */
const timed = (source) => !['file', 'user-day', 'user-month', 'user-year', 'user-none'].includes(source);

/** Whether the date is not really known. */
const unsure = (source) => source === 'file' || source === 'user-none';

module.exports = { coarse, timed, unsure };
