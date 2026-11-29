// Evaluates an exercise's `calc` expression, so the app can recompute every
// derived number Claude wrote (Claude has no shell in a run and cannot).
// A small recursive-descent parser: numbers, + - * / ( ), unary minus, and
// min(a,b,...), max(a,b,...), round(x[,digits]), abs(x). No names, no eval().

export class CalcError extends Error {}

const FUNCS: Record<string, (...a: number[]) => number> = {
  min: (...a) => Math.min(...a),
  max: (...a) => Math.max(...a),
  abs: (x) => Math.abs(x),
  round: (x, d = 0) => {
    const f = 10 ** d;
    return Math.round(x * f) / f;
  },
};

export function evaluate(expr: string): number {
  // Thousands apostrophes and spaces are allowed inside numbers ("16'000").
  const src = expr.replace(/[’']/g, '');
  let i = 0;

  const peek = () => {
    while (src[i] === ' ') i++;
    return src[i];
  };
  const take = (ch: string) => {
    if (peek() !== ch) throw new CalcError(`expected "${ch}" at ${i} in "${expr}"`);
    i++;
  };

  function number(): number {
    peek();
    const m = /^(\d+(?:\.\d+)?|\.\d+)/.exec(src.slice(i));
    if (!m) throw new CalcError(`number expected at ${i} in "${expr}"`);
    i += m[0].length;
    return Number(m[0]);
  }

  function primary(): number {
    const c = peek();
    if (c === '(') {
      i++;
      const v = sum();
      take(')');
      return v;
    }
    if (c === '-') {
      i++;
      return -primary();
    }
    if (c === '+') {
      i++;
      return primary();
    }
    const name = /^[a-z]+/.exec(src.slice(i));
    if (name) {
      const fn = FUNCS[name[0]];
      if (!fn) throw new CalcError(`unknown function "${name[0]}" in "${expr}"`);
      i += name[0].length;
      take('(');
      const args = [sum()];
      while (peek() === ',') {
        i++;
        args.push(sum());
      }
      take(')');
      return fn(...args);
    }
    return number();
  }

  function product(): number {
    let v = primary();
    for (;;) {
      const c = peek();
      if (c === '*' || c === '×') {
        i++;
        v *= primary();
      } else if (c === '/' || c === '÷') {
        i++;
        const d = primary();
        if (d === 0) throw new CalcError(`division by zero in "${expr}"`);
        v /= d;
      } else return v;
    }
  }

  function sum(): number {
    let v = product();
    for (;;) {
      const c = peek();
      if (c === '+') {
        i++;
        v += product();
      } else if (c === '-' || c === '−') {
        i++;
        v -= product();
      } else return v;
    }
  }

  const v = sum();
  if (peek() !== undefined) throw new CalcError(`unexpected "${src[i]}" at ${i} in "${expr}"`);
  if (!Number.isFinite(v)) throw new CalcError(`"${expr}" is not a finite number`);
  return v;
}
