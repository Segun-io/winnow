import { expect, test } from 'vitest'
import { parseCsv } from './csv'

test.each([
  ['', []],
  ['a,b\n1,2\n', [['a', 'b'], ['1', '2']]],
  ['\uFEFFa,b\r\n\r\n1,\r\n', [['a', 'b'], ['1', '']]],
  ['a,"b, ""c""\nd",', [['a', 'b, "c"\nd', '']]],
  ['12" vinyl,x', [['12" vinyl', 'x']]],
])('reads %j', (text, rows) => {
  expect(parseCsv(text)).toEqual({ rows, isDamaged: false })
})

test.each(['a,b\n1,"2', 'a,b\n"1"x,2\nc,d'])('keeps what comes before the damage in %j', (text) => {
  expect(parseCsv(text)).toEqual({ rows: [['a', 'b']], isDamaged: true })
})

test('reads a value of several megabytes', () => {
  const long = 'x'.repeat(5_000_000)
  expect(parseCsv(`"${long}",b`).rows).toEqual([[long, 'b']])
  expect(parseCsv(`"${long}`)).toEqual({ rows: [], isDamaged: true })
})
