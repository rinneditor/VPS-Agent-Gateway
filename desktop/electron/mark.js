// Shared by the tray bitmap and installer icon. Coordinates are in a 32-point grid.
export function mark(x, y) {
  const opacity = Math.max(
    0,
    Math.min(1, 7.5 - Math.hypot(Math.max(0, Math.abs(x - 16) - 9), Math.max(0, Math.abs(y - 16) - 9))),
  );
  const distance = Math.hypot(Math.max(0, Math.abs(x - 16) - 7), Math.max(0, Math.abs(y - 14) - 4));
  const line =
    (distance <= 3 && distance >= 1) ||
    (y >= 21 && y < 24 && x >= 15 && x < 17) ||
    (y >= 23 && y < 25 && x >= 11 && x < 21);
  const t = (x * 0.32 + y * 0.68) / 32;
  return line
    ? [255, 255, 255, 255]
    : [
        Math.round(25 + 70 * Math.max(0, 1 - 2 * t)),
        Math.round(202 - 115 * t),
        Math.round(255 - t * 26),
        Math.round(255 * opacity),
      ];
}
