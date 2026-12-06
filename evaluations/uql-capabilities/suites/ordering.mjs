export function compareNullable(a, b, descending = false) {
    if (a === b) return 0;
    if (a === null) return descending ? 1 : -1;
    if (b === null) return descending ? -1 : 1;
    return descending ? b - a : a - b;
}
