import { describe, expect, it } from 'vitest'
import { h } from '@luckylillia-dev/plugin-sdk'
import {
  parseSealTextToWireElements,
  satoriToWireElements,
  wireElementsToSatori,
  wireElementsToSealText,
} from '../src/protocol/elements.js'

describe('protocol/elements', () => {
  it('converts Satori elements to WireElements and SealDice CQ text', () => {
    const nodes = [
      h('quote', { id: 'm100' }),
      h('at', { id: '12345', name: 'Alice' }),
      h.text(' .r 1d100'),
      h('face', { id: '13', name: '呲牙' }),
      h.image('https://example.com/a.png'),
    ]

    const wire = satoriToWireElements(nodes)
    expect(wire).toEqual([
      { type: 'quote', id: 'm100' },
      { type: 'at', id: '12345', name: 'Alice' },
      { type: 'text', text: ' .r 1d100' },
      { type: 'face', id: '13', name: '呲牙' },
      { type: 'image', url: 'https://example.com/a.png' },
    ])

    const text = wireElementsToSealText(wire)
    expect(text).toBe(
      '[CQ:reply,id=m100][CQ:at,qq=12345] .r 1d100[CQ:face,id=13][CQ:image,url=https://example.com/a.png]',
    )
  })

  it('parses inline SealDice CQ codes back to WireElements and Satori elements', () => {
    const raw =
      '[CQ:reply,id=msg-9][CQ:at,qq=10086] 掷出了 1d100=42 [CQ:face,id=14][CQ:image,url=https://img.test/dice.png]'
    const wire = parseSealTextToWireElements(raw)
    expect(wire).toEqual([
      { type: 'quote', id: 'msg-9' },
      { type: 'at', id: '10086' },
      { type: 'text', text: ' 掷出了 1d100=42 ' },
      { type: 'face', id: '14' },
      { type: 'image', url: 'https://img.test/dice.png' },
    ])

    const { nodes, quoteId } = wireElementsToSatori(wire)
    expect(quoteId).toBe('msg-9')
    expect(nodes.map((n) => n.type)).toEqual(['at', 'text', 'face', 'img'])
  })

  it('unescapes CQ entities safely without double decoding', () => {
    const wire = parseSealTextToWireElements('A&#44;B &amp;#44; [CQ:at,qq=all]')
    expect(wire).toEqual([
      { type: 'text', text: 'A,B &#44; ' },
      { type: 'at', id: 'all', isAll: true },
    ])
  })

  it('round-trips CQ file tags and inline base64 images', () => {
    const fileWire = parseSealTextToWireElements('[CQ:file,file=https://files.test/sheet.pdf,name=sheet.pdf]')
    expect(fileWire).toEqual([
      { type: 'file', file: 'https://files.test/sheet.pdf', filename: 'sheet.pdf' },
    ])

    const cqText = wireElementsToSealText([
      { type: 'image', base64: 'data:image/png;base64,aGVsbG8=' },
      { type: 'file', url: 'https://files.test/sheet.pdf', filename: 'sheet.pdf' },
    ])
    expect(cqText).toBe(
      '[CQ:image,file=base64://aGVsbG8=][CQ:file,file=https://files.test/sheet.pdf,name=sheet.pdf]',
    )
  })
})
