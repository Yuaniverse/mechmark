function pad2(value) {
  return String(value).padStart(2, '0');
}

export function formatLocalTimestamp(date) {
  return [
    date.getFullYear(),
    pad2(date.getMonth() + 1),
    pad2(date.getDate()),
  ].join('-') + '_' + [
    pad2(date.getHours()),
    pad2(date.getMinutes()),
    pad2(date.getSeconds()),
  ].join('-');
}

export function createSnipFilenameGenerator() {
  const timestampCounts = new Map();

  return (date = new Date()) => {
    const timestamp = formatLocalTimestamp(date);
    const sequence = (timestampCounts.get(timestamp) ?? 0) + 1;
    timestampCounts.set(timestamp, sequence);

    const sequenceSuffix = sequence > 1 ? `_${sequence}` : '';
    return `snip_${timestamp}${sequenceSuffix}.png`;
  };
}

// Export output is always PNG. Preserve a source PNG name, otherwise replace
// the source extension so the downloaded file never claims to be JPEG/HEIC.
export function pngOutputName(sourceName) {
  const name = String(sourceName || '').trim() || 'mechmark';
  return /\.png$/i.test(name) ? name : name.replace(/\.[^.]+$/, '') + '.png';
}
