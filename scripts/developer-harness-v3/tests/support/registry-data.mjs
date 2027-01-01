// Tests only (a support module, no suite): the mutation registry ops/sim/mutations-gamma.mjs is PURE DATA. It holds the text of production lines inside string literals, so the words import(, require( and createVmBackend stand in it,
// but nothing in it may be code. The registry has ONE EXACT FORM, and that is what is checked, not a list of forbidden or allowed words: a list of names and signs lets through real code made only of allowed names (a call of the
// constructor of Object, in any place), while a text that must match one whole form has no room for anything else. Reading (one regular expression with alternatives, from left to right, so a quote inside a comment opens nothing):
// every comment becomes nothing, every single- or double-quoted string literal becomes one sign (~), all white space goes. A ~ that stands outside the literals of the raw text is a problem of its own (else it could pose as a literal).
// The whole skeleton must then match FORM: the list of tuples of five strings, the helper S, the list of signatures; nothing before, between or after, nothing optional. Used by d38-rem-signer and v3r-worker-custody; the exemption stays
// bound to the exact path in each of them.
// The raw text is judged first: JavaScript ends a // comment at LF, at a lone CR (not followed by LF), at U+2028 and at U+2029, but the expression below reads a comment on to the next LF, so code behind one of the other three would run
// unseen. Those three are therefore a problem of their own (anywhere in the text); with none of them a line ends only at LF or CRLF and the comment reading is exact. CRLF stays allowed (a checkout on Windows).
const LINE_ENDS_THE_READING_MISSES = /\r(?!\n)|\u2028|\u2029/
const LITERALS_AND_COMMENTS = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g
// the exact form, in the parts that are told apart when it does not match (the skeleton has no white space)
const FORM_PARTS = [/exportconstGAMMA_MUTATIONS=\[/, /(?:\[~,~,~,~,~\],)+/, /\]constS=\(\.\.\.t\)=>Object\.freeze\(t\)exportconstGAMMA_SIGNATURES=Object\.freeze\(\{/, /(?:M\d+:S\(~(?:,~)*\),)+/, /\}\)/]
const FORM = new RegExp(`^${FORM_PARTS.map((p) => p.source).join('')}$`)

/** the reasons why a text is not pure data (an empty list: it is) */
export function registryDataProblems(raw) {
  const text = String(raw); const problems = []
  if (LINE_ENDS_THE_READING_MISSES.test(text)) problems.push('a line end that the reading of comments does not see (a lone CR, U+2028 or U+2029): JavaScript ends a // comment there, so code behind it would run unseen')
  if (text.replace(LITERALS_AND_COMMENTS, ' ').includes('~')) problems.push('a ~ outside the strings and comments (the sign that stands for a string in the skeleton)')
  const literals = []
  const skeleton = text.replace(LITERALS_AND_COMMENTS, (m) => { if (m.startsWith('//') || m.startsWith('/*')) return ''; literals.push(m); return '~' }).replace(/\s+/g, '')
  if (!FORM.test(skeleton)) {
    let at = 0; for (const part of FORM_PARTS) { const m = new RegExp(part.source, 'y'); m.lastIndex = at; if (!m.test(skeleton)) break; at = m.lastIndex }
    problems.push(`the registry does not have its one exact form (two lists, nothing before, between or after them), near: ${skeleton.slice(Math.max(0, at - 20), at + 40)}`)
    return problems
  }
  // An id stands once among the labels and once among the signature keys: the checker reads a label and a key by its id, so a second one would be read as the first or shadow it. With the exact form proven, the first list holds five strings per tuple
  // (the label is the first of them) and the keys of the second list are the only M<number>: outside the strings.
  const twice = (ids) => [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))]
  // the id of a label is read as the checker reads it (idOf of ops/sim/mutation-check.mjs: /^(M\d+)\b/), so "M1544: text" has the id M1544, but the id must stand PLAINLY in the raw text: M, digits, then a space or a colon (an escape inside or directly behind the digits would be read by the checker as another id than the one seen here); a label without such an id is a problem of its own
  const labels = []; for (let i = 0; i < (skeleton.match(/\[~,~,~,~,~\]/g)?.length ?? 0); i += 1) { const id = /^["']M(\d+)[ :]/.exec(literals[5 * i])?.[1]; if (id === undefined) problems.push(`the label of tuple ${i + 1} has no id (M<number> at its start)`); else labels.push(id) }
  const keys = [...skeleton.matchAll(/(?<![A-Za-z0-9_$])M(\d+):S\(/g)].map((x) => x[1])
  for (const id of twice(labels)) problems.push(`the label of M${id} stands more than once`)
  for (const id of twice(keys)) problems.push(`the signature key M${id} stands more than once`)
  return problems
}
