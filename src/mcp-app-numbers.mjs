const subscripts = '₀₁₂₃₄₅₆₇₈₉';
const exactDecimal = new Intl.NumberFormat('en-US', { useGrouping: false, maximumSignificantDigits: 17 });

export function compactDecimal(value) {
  return value.replace(/(?<![\d.,])0\.(0{3,})([1-9]\d*)/g, (_, zeros, digits) => {
    const count = String(zeros.length - 1).replace(/\d/g, (digit) => subscripts[Number(digit)]);
    return `0.0${count}${digits}`;
  });
}

export function fullDecimal(value) {
  return value.replace(/0\.0([₀₁₂₃₄₅₆₇₈₉]+)([1-9]\d*)/g, (original, count, digits) => {
    const zeros = Number([...count].map((digit) => subscripts.indexOf(digit)).join(''));
    return zeros <= 323 ? `0.${'0'.repeat(zeros + 1)}${digits}` : original;
  });
}

export function exactUsd(value) {
  return Number.isFinite(value) ? `$${exactDecimal.format(value)}` : null;
}
