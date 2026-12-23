'use strict';
// AP-114: 시험 소스에서 USERPROFILE 없이 HOME을 넣는 자리를 찾는다(isolated-env.test.js가 쓴다).
// 저장소에 JS 파서가 없고 Node 안의 acorn은 --expose-internals가 있어야 읽히는 내부 API라서, 작은 토큰 분석기로 본다.
// 문자열, 템플릿 문자열, 주석, 정규식 리터럴은 건너뛰고 괄호 짝을 맞춘다. 이 분석기가 놓치는 표기는 isolated-env.test.js의 fixture에 적었다.

const KEYWORDS_BEFORE_EXPR = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof', 'yield', 'await']);
const PUNCT = ['>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=',
  '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '**'];

// 토큰: { type: 'name'|'num'|'str'|'tmpl'|'regex'|'punct', value, pos }. 치환이 없는 템플릿 문자열은 'str'로 낸다.
// 치환이 있는 템플릿은 조각마다 'tmpl'(value null)을 내고, ${ } 안의 식은 보통 토큰으로 낸다.
function tokenize(src) {
  const tokens = [];
  const braces = []; // '{' 또는 '${'(템플릿 치환) 표시
  let i = 0;
  const prevSignificant = () => tokens[tokens.length - 1];
  const regexAllowed = () => {
    const t = prevSignificant();
    if (!t) return true;
    if (t.type === 'name') return KEYWORDS_BEFORE_EXPR.has(t.value);
    if (t.type === 'punct') return ![')', ']', '}', '++', '--'].includes(t.value);
    return false;
  };
  const readString = quote => {
    let j = i + 1;
    let out = '';
    while (j < src.length && src[j] !== quote) {
      if (src[j] === '\\') { out += src[j + 1]; j += 2; continue; }
      if (src[j] === '\n') break; // 닫히지 않은 문자열: 줄 끝에서 멈춘다
      out += src[j++];
    }
    tokens.push({ type: 'str', value: out, pos: i });
    i = j + 1;
  };
  // 템플릿 조각 하나를 읽는다. `에서 끝나면 true, ${에서 멈추면 false.
  const readTemplateChunk = (start, first) => {
    let j = start;
    let out = '';
    while (j < src.length) {
      if (src[j] === '\\') { out += src[j + 1]; j += 2; continue; }
      if (src[j] === '`') {
        tokens.push(first ? { type: 'str', value: out, pos: start - 1 } : { type: 'tmpl', value: null, pos: start });
        i = j + 1;
        return true;
      }
      if (src[j] === '$' && src[j + 1] === '{') {
        tokens.push({ type: 'tmpl', value: null, pos: start });
        braces.push('${');
        i = j + 2;
        return false;
      }
      out += src[j++];
    }
    tokens.push({ type: 'tmpl', value: null, pos: start });
    i = j;
    return true;
  };
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { const end = src.indexOf('*/', i + 2); i = end < 0 ? src.length : end + 2; continue; }
    if (c === '#' && i === 0 && src[1] === '!') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '\'' || c === '"') { readString(c); continue; }
    if (c === '`') { readTemplateChunk(i + 1, true); continue; }
    if (c === '/' && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== '\n') {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        else if (src[j] === '/' && !inClass) break;
        j++;
      }
      j++;
      while (j < src.length && /[a-z]/i.test(src[j])) j++;
      tokens.push({ type: 'regex', value: src.slice(i, j), pos: i });
      i = j;
      continue;
    }
    const word = /^[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*/.exec(src.slice(i, i + 200));
    if (word) { tokens.push({ type: 'name', value: word[0], pos: i }); i += word[0].length; continue; }
    const num = /^(?:\d|\.\d)[\w.]*/.exec(src.slice(i, i + 100));
    if (num) { tokens.push({ type: 'num', value: num[0], pos: i }); i += num[0].length; continue; }
    if (c === '{') { braces.push('{'); tokens.push({ type: 'punct', value: '{', pos: i }); i++; continue; }
    if (c === '}') {
      if (braces.pop() === '${') { readTemplateChunk(i + 1, false); continue; }
      tokens.push({ type: 'punct', value: '}', pos: i }); i++; continue;
    }
    const op = PUNCT.find(p => src.startsWith(p, i)) || c;
    tokens.push({ type: 'punct', value: op, pos: i });
    i += op.length;
  }
  return tokens;
}

const isPunct = (t, value) => t && t.type === 'punct' && t.value === value;
const OPEN = { '(': ')', '[': ']', '{': '}' };

// 여는 괄호마다 짝이 되는 닫는 괄호의 위치를 적는다.
function matchBrackets(tokens) {
  const match = new Map();
  const stack = [];
  tokens.forEach((t, k) => {
    if (t.type !== 'punct') return;
    if (OPEN[t.value]) stack.push(k);
    else if ([')', ']', '}'].includes(t.value) && stack.length && OPEN[tokens[stack[stack.length - 1]].value] === t.value) match.set(stack.pop(), k);
  });
  return match;
}

// 앞 토큰이 식이 올 자리인지 본다. 아니면 { 는 블록이다.
const EXPR_BEFORE = new Set(['(', ',', ':', '=', '[', '?', '...', '||', '&&', '??', '+', '-', '!', '||=', '&&=', '??=']);
function startsExpression(tokens, open, closeToOpen) {
  const prev = tokens[open - 1];
  if (!prev) return false;
  if (isPunct(prev, ':')) return !afterCaseLabel(tokens, open - 1, closeToOpen);
  if (prev.type === 'punct') return EXPR_BEFORE.has(prev.value);
  return prev.type === 'name' && ['return', 'yield', 'await', 'case'].includes(prev.value);
}

// colon이 case x: 나 default: 의 : 인지 본다. 그 뒤의 { 는 블록이다.
function afterCaseLabel(tokens, colon, closeToOpen) {
  const before = tokens[colon - 1];
  if (before && before.type === 'name' && before.value === 'default') {
    const t = tokens[colon - 2]; // { default: 와 , default: 는 객체 키다
    return !(isPunct(t, '{') || isPunct(t, ','));
  }
  for (let k = colon - 1; k >= 0; k--) {
    const t = tokens[k];
    if (closeToOpen.has(k)) { k = closeToOpen.get(k); continue; }
    if (t.type === 'name' && t.value === 'case') return true;
    if (t.type === 'punct' && ['{', '(', '[', ',', ';', '?', ':'].includes(t.value)) return false;
  }
  return false;
}

// 객체 리터럴의 바로 아래 항목을 쉼표로 나눠 키를 돌려준다. 계산된 키를 문자열로 알 수 없으면 key는 null이다.
function objectKeys(tokens, open, close, match) {
  const keys = [];
  let k = open + 1;
  while (k < close) {
    const start = k;
    while (k < close && !isPunct(tokens[k], ',')) k = match.has(k) ? match.get(k) + 1 : k + 1;
    const entry = tokens.slice(start, k);
    k++;
    if (!entry.length || isPunct(entry[0], '...')) continue;
    const [first, second] = entry;
    if (isPunct(first, '[')) {
      const end = match.get(start);
      if (!isPunct(tokens[end + 1], ':')) continue;
      const inner = tokens.slice(start + 1, end);
      keys.push({ key: inner.length === 1 && inner[0].type === 'str' ? inner[0].value : null, pos: first.pos });
    } else if ((first.type === 'name' || first.type === 'str' || first.type === 'num') && isPunct(second, ':')) {
      keys.push({ key: first.value, pos: first.pos });
    } else if (first.type === 'name' && entry.length === 1) {
      keys.push({ key: first.value, pos: first.pos }); // 줄임 표기 { HOME }
    }
  }
  return keys;
}

// { } 나 [ ] 가 구조 분해 패턴인지 본다: const/let/var { }, { } = x, 함수 인자 ({ }) => 와 f({ }) { }.
function isPattern(tokens, open, close) {
  const prev = tokens[open - 1];
  if (prev && prev.type === 'name' && ['const', 'let', 'var'].includes(prev.value)) return true;
  if (isPunct(tokens[close + 1], '=')) return true;
  // 인자 하나는 바로 뒤에 , 나 ) 가 온다. [a].includes(x) 처럼 뒤에 식이 이어지면 인자 패턴이 아니다.
  if ((isPunct(prev, '(') || isPunct(prev, ',')) && (isPunct(tokens[close + 1], ',') || isPunct(tokens[close + 1], ')'))) {
    // 인자 목록 안이면 닫는 ) 뒤에 => 나 { 가 온다.
    let depth = 0;
    for (let k = close + 1; k < tokens.length; k++) {
      const t = tokens[k];
      if (t.type !== 'punct') continue;
      if (OPEN[t.value]) depth++;
      else if ([')', ']', '}'].includes(t.value)) {
        if (depth-- > 0) continue;
        return t.value === ')' && (isPunct(tokens[k + 1], '=>') || isPunct(tokens[k + 1], '{'));
      }
    }
  }
  return false;
}

// a.HOME =, a['HOME'] = 의 대상 a를 글자로 만든다. 이름, ., ?., [..] 사슬만 따라간다.
function memberTarget(tokens, end, closeToOpen) {
  const parts = [];
  let k = end;
  for (;;) {
    const t = tokens[k];
    if (t && t.type === 'name') { parts.unshift(t.value); k--; }
    else if (isPunct(t, ']') && closeToOpen.has(k)) {
      const open = closeToOpen.get(k);
      parts.unshift(tokens.slice(open, k + 1).map(x => x.type === 'str' ? JSON.stringify(x.value) : x.value).join(''));
      k = open - 1;
    } else break;
    if (isPunct(tokens[k], '.') || isPunct(tokens[k], '?.')) { parts.unshift('.'); k--; continue; }
    // a['x'] 처럼 [ ] 바로 앞에 이름이나 ] 가 있으면 사슬이 이어진다.
    if (isPunct(tokens[k + 1], '[') && tokens[k] && (tokens[k].type === 'name' || isPunct(tokens[k], ']'))) continue;
    break;
  }
  return parts.join('');
}

// 대입 a.KEY = x 와 a['KEY'] = x 를 찾는다. scope는 둘러싼 가장 안쪽 { 의 위치다.
function assignments(tokens, match) {
  const closeToOpen = new Map([...match].map(([o, c]) => [c, o]));
  const found = [];
  const enclosing = [];
  const scopeAt = [];
  tokens.forEach((t, k) => {
    if (isPunct(t, '{')) enclosing.push(k);
    scopeAt[k] = enclosing.length ? enclosing[enclosing.length - 1] : -1;
    if (isPunct(t, '}')) enclosing.pop();
  });
  tokens.forEach((t, k) => {
    if (!isPunct(t, '=')) return;
    let key; let targetEnd;
    const a = tokens[k - 1]; const b = tokens[k - 2];
    if (a && a.type === 'name' && (isPunct(b, '.') || isPunct(b, '?.'))) { key = a.value; targetEnd = k - 3; }
    else if (isPunct(a, ']') && tokens[k - 2] && tokens[k - 2].type === 'str' && isPunct(tokens[k - 3], '[')) { key = tokens[k - 2].value; targetEnd = k - 4; }
    else return;
    const target = memberTarget(tokens, targetEnd, closeToOpen);
    if (target) found.push({ key, target, scope: scopeAt[k], pos: a.pos });
  });
  return found;
}

// 객체 리터럴마다 { 의 글자 위치와 바로 아래 키를 돌려준다.
function objectLiterals(tokens, match) {
  const objects = [];
  // 구조 분해 패턴(pattern: true)과 그 안의 기본값 식(pattern: false) 범위. 안쪽 { 는 가장 가까운 범위를 따른다.
  const ranges = [];
  const closeToOpen = new Map([...match].map(([o, c]) => [c, o]));
  // 바깥 괄호를 먼저 보아야 구조 분해 안쪽의 { 를 건너뛸 수 있다.
  for (const [open, close] of [...match].sort((x, y) => x[0] - y[0])) {
    const brace = isPunct(tokens[open], '{');
    if (!brace && !isPunct(tokens[open], '[')) continue;
    const inner = ranges.filter(r => open > r.open && close < r.close).pop();
    if (inner && inner.pattern) {
      // 패턴 안에서 = 뒤의 괄호는 기본값 식이다: ({ env = { HOME: d } }) 의 안쪽 { }
      if (!isPunct(tokens[open - 1], '=')) { ranges.push({ open, close, pattern: true }); continue; }
      ranges.push({ open, close, pattern: false });
    } else if (isPattern(tokens, open, close)) { ranges.push({ open, close, pattern: true }); continue; }
    if (brace && startsExpression(tokens, open, closeToOpen)) objects.push({ pos: tokens[open].pos, keys: objectKeys(tokens, open, close, match) });
  }
  return objects;
}

// 소스에서 USERPROFILE 없이 HOME을 넣는 줄 번호를 돌려준다(오름차순, 중복 없음).
function homeWithoutProfile(source) {
  const tokens = tokenize(source);
  const match = matchBrackets(tokens);
  const lineOf = pos => source.slice(0, pos).split('\n').length;
  const lines = new Set();
  for (const { keys } of objectLiterals(tokens, match)) {
    const home = keys.find(x => x.key === 'HOME');
    if (home && !keys.some(x => x.key === 'USERPROFILE')) lines.add(lineOf(home.pos));
  }
  const assigned = assignments(tokens, match);
  for (const h of assigned.filter(x => x.key === 'HOME')) {
    if (!assigned.some(x => x.key === 'USERPROFILE' && x.target === h.target && x.scope === h.scope)) lines.add(lineOf(h.pos));
  }
  return [...lines].sort((x, y) => x - y);
}

// 검증용: 객체 리터럴로 본 { 의 글자 위치 목록(AP-114 verify.md가 Node 안의 acorn 결과와 맞춰 봤다).
function objectStarts(source) {
  const tokens = tokenize(source);
  return objectLiterals(tokens, matchBrackets(tokens)).map(o => o.pos);
}

module.exports = { homeWithoutProfile, objectStarts };
