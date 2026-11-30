import './editorV2-dom';

import JSZip from 'jszip';
import mammoth from 'mammoth';

import type * as EditorPaste from '../_editorPaste';
import type * as WordListMarkers from '../_wordListMarkers';

// The real mammoth. Its Node build reads a `buffer` where the browser
// build, which the editor gets, reads an `arrayBuffer`.
jest.mock('mammoth', () => {
  const real = jest.requireActual('mammoth');
  return {
    __esModule: true,
    default: {
      ...real,
      convertToHtml: (input: { arrayBuffer: ArrayBuffer }, opts?: unknown) =>
        real.convertToHtml({ buffer: Buffer.from(input.arrayBuffer) }, opts),
    },
  };
});

// `dirtyClean-browser` binds these DOM globals when it loads, and the
// markers are read and written with the browser's XML parser.
const g = globalThis as Record<string, unknown>;
const win = g.window as Record<string, unknown>;
g.Node ??= win.Node;
g.Text ??= win.Text;
g.DocumentFragment ??= win.DocumentFragment;
g.DOMParser ??= win.DOMParser;
g.XMLSerializer ??= win.XMLSerializer;

/* eslint-disable @typescript-eslint/no-var-requires */
const { addWordListMarkers } =
  require('../_wordListMarkers') as typeof WordListMarkers;
const { cleanPastedHtml, prepareWordDocument } =
  require('../_editorPaste') as typeof EditorPaste;
/* eslint-enable @typescript-eslint/no-var-requires */

// ---------------------------------------------------------------------------

const NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

type Lvl = { fmt: string; start?: number; text?: string };

/** `abstractNum`s by id, each a list of levels from 0. */
const numberingXml = (
  abstracts: Record<string, Array<Lvl>>,
  nums: Record<string, { abstract: string; overrides?: string }>,
) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering ${NS}>` +
  Object.entries(abstracts)
    .map(
      ([id, levels]) =>
        `<w:abstractNum w:abstractNumId="${id}">` +
        levels
          .map(
            (l, i) =>
              `<w:lvl w:ilvl="${i}"><w:start w:val="${l.start ?? 1}"/>` +
              `<w:numFmt w:val="${l.fmt}"/>` +
              `<w:lvlText w:val="${l.text ?? `%${i + 1})`}"/></w:lvl>`,
          )
          .join('') +
        `</w:abstractNum>`,
    )
    .join('') +
  Object.entries(nums)
    .map(
      ([id, n]) =>
        `<w:num w:numId="${id}"><w:abstractNumId w:val="${n.abstract}"/>` +
        (n.overrides || '') +
        `</w:num>`,
    )
    .join('') +
  `</w:numbering>`;

/** A list item: numbering `numId`, level `ilvl`. */
const item = (text: string, numId: string, ilvl = 0) =>
  `<w:p><w:pPr><w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/>` +
  `</w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;

const para = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

const styled = (text: string, styleId: string) =>
  `<w:p><w:pPr><w:pStyle w:val="${styleId}"/></w:pPr>` +
  `<w:r><w:t>${text}</w:t></w:r></w:p>`;

const docx = async (
  body: string,
  numbering?: string,
  styles?: string,
): Promise<ArrayBuffer> => {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `</Types>`,
  );
  const rel = (id: string, type: string, target: string) =>
    `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
  const rels = (inner: string) =>
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${inner}</Relationships>`;
  zip.file(
    '_rels/.rels',
    rels(rel('rId1', 'officeDocument', 'word/document.xml')),
  );
  zip.file(
    'word/_rels/document.xml.rels',
    rels(
      (numbering ? rel('rId2', 'numbering', 'numbering.xml') : '') +
        (styles ? rel('rId3', 'styles', 'styles.xml') : ''),
    ),
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NS}><w:body>${body}</w:body></w:document>`,
  );
  numbering && zip.file('word/numbering.xml', numbering);
  styles && zip.file('word/styles.xml', styles);
  return zip.generateAsync({ type: 'arraybuffer' });
};

/** The paragraphs' text after `addWordListMarkers`. */
const markedText = async (buffer: ArrayBuffer) => {
  const zip = await JSZip.loadAsync(await addWordListMarkers(buffer));
  const xml = await zip.file('word/document.xml')!.async('string');
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  return Array.from(doc.getElementsByTagName('w:p')).map((p) => p.textContent);
};

const LETTERS = { '1': [{ fmt: 'lowerLetter' }] };

// ---------------------------------------------------------------------------

describe('addWordListMarkers', () => {
  it('writes the letters of a lettered list into its items', async () => {
    const file = await docx(
      item('fyrsti', '1') + item('annar', '1') + item('þriðji', '1'),
      numberingXml(LETTERS, { '1': { abstract: '1' } }),
    );
    expect(await markedText(file)).toEqual([
      'a) fyrsti',
      'b) annar',
      'c) þriðji',
    ]);
  });

  it('upper-case letters and roman numerals', async () => {
    const file = await docx(
      item('A1', '1') +
        item('A2', '1') +
        item('I1', '2') +
        item('I2', '2') +
        item('I3', '2') +
        item('i4', '3') +
        item('i5', '3'),
      numberingXml(
        {
          '1': [{ fmt: 'upperLetter' }],
          '2': [{ fmt: 'upperRoman' }],
          '3': [{ fmt: 'lowerRoman', start: 4 }],
        },
        {
          '1': { abstract: '1' },
          '2': { abstract: '2' },
          '3': { abstract: '3' },
        },
      ),
    );
    expect(await markedText(file)).toEqual([
      'A) A1',
      'B) A2',
      'I) I1',
      'II) I2',
      'III) I3',
      'iv) i4',
      'v) i5',
    ]);
  });

  it('leaves numbered and bulleted lists alone', async () => {
    const file = await docx(
      item('einn', '1') + item('tveir', '1') + item('punktur', '2'),
      numberingXml(
        { '1': [{ fmt: 'decimal' }], '2': [{ fmt: 'bullet', text: '•' }] },
        { '1': { abstract: '1' }, '2': { abstract: '2' } },
      ),
    );
    const buffer = file;
    expect(await addWordListMarkers(buffer)).toBe(buffer);
  });

  it('counts a lettered level under numbered items, restarting under each', async () => {
    const file = await docx(
      item('1', '1') +
        item('1a', '1', 1) +
        item('1b', '1', 1) +
        item('2', '1') +
        item('2a', '1', 1),
      numberingXml(
        { '1': [{ fmt: 'decimal' }, { fmt: 'lowerLetter' }] },
        { '1': { abstract: '1' } },
      ),
    );
    expect(await markedText(file)).toEqual([
      '1',
      'a) 1a',
      'b) 1b',
      '2',
      'a) 2a',
    ]);
  });

  it('continues a list across a paragraph between its items', async () => {
    const file = await docx(
      item('fyrsti', '1') + para('Millitexti') + item('annar', '1'),
      numberingXml(LETTERS, { '1': { abstract: '1' } }),
    );
    expect(await markedText(file)).toEqual([
      'a) fyrsti',
      'Millitexti',
      'b) annar',
    ]);
  });

  it('restarts where a w:num says so (startOverride)', async () => {
    const file = await docx(
      item('a', '1') +
        item('b', '1') +
        item('aftur a', '2') +
        item('aftur b', '2'),
      numberingXml(LETTERS, {
        '1': { abstract: '1' },
        '2': {
          abstract: '1',
          overrides:
            '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride>',
        },
      }),
    );
    expect(await markedText(file)).toEqual([
      'a) a',
      'b) b',
      'a) aftur a',
      'b) aftur b',
    ]);
  });

  it('a list starting further on starts there', async () => {
    const file = await docx(
      item('c', '1') + item('d', '1'),
      numberingXml(
        { '1': [{ fmt: 'lowerLetter', start: 3 }] },
        { '1': { abstract: '1' } },
      ),
    );
    expect(await markedText(file)).toEqual(['c) c', 'd) d']);
  });

  it('goes on aa, bb after z', async () => {
    const file = await docx(
      Array.from({ length: 28 }, (_, i) => item('x' + i, '1')).join(''),
      numberingXml(LETTERS, { '1': { abstract: '1' } }),
    );
    const text = await markedText(file);
    expect(text[25]).toBe('z) x25');
    expect(text[26]).toBe('aa) x26');
    expect(text[27]).toBe('bb) x27');
  });

  it('numbering set by a paragraph style, inherited through basedOn', async () => {
    const styles =
      `<?xml version="1.0"?><w:styles ${NS}>` +
      `<w:style w:type="paragraph" w:styleId="Stafl"><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>` +
      `<w:style w:type="paragraph" w:styleId="Stafl2"><w:basedOn w:val="Stafl"/></w:style>` +
      `</w:styles>`;
    const file = await docx(
      styled('fyrsti', 'Stafl') + styled('annar', 'Stafl2'),
      numberingXml(LETTERS, { '1': { abstract: '1' } }),
      styles,
    );
    expect(await markedText(file)).toEqual(['a) fyrsti', 'b) annar']);
  });

  it('numId 0 turns numbering off', async () => {
    const file = await docx(
      item('ekki', '0'),
      numberingXml(LETTERS, { '1': { abstract: '1' } }),
    );
    expect(await addWordListMarkers(file)).toBe(file);
  });

  it('returns the same buffer for a file with no numbering, or not a .docx', async () => {
    const noNumbering = await docx(para('texti'));
    expect(await addWordListMarkers(noNumbering)).toBe(noNumbering);

    const junk = new ArrayBuffer(8);
    const error = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    expect(await addWordListMarkers(junk)).toBe(junk);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

// ---------------------------------------------------------------------------

describe('prepareWordDocument keeps Word list numbering (with mammoth)', () => {
  it('a lettered list becomes <ol type="a">, a numbered one stays numbered', async () => {
    const file = await docx(
      item('Stafliður eitt', '1') +
        item('Stafliður tvö', '1') +
        para('Millitexti') +
        item('Töluliður eitt', '2') +
        item('Töluliður tvö', '2'),
      numberingXml(
        {
          '1': [{ fmt: 'lowerLetter' }],
          '2': [{ fmt: 'decimal', text: '%1.' }],
        },
        { '1': { abstract: '1' }, '2': { abstract: '2' } },
      ),
    );
    // Without the markers, mammoth makes both plain lists.
    expect((await mammoth.convertToHtml({ arrayBuffer: file })).value).toBe(
      '<ol><li>Stafliður eitt</li><li>Stafliður tvö</li></ol><p>Millitexti</p>' +
        '<ol><li>Töluliður eitt</li><li>Töluliður tvö</li></ol>',
    );
    const html = await prepareWordDocument(file);
    expect(html).toBe(
      '<ol type="a"><li>Stafliður eitt</li><li>Stafliður tvö</li></ol><p>Millitexti</p>' +
        '<ol><li>Töluliður eitt</li><li>Töluliður tvö</li></ol>',
    );
    // and the cleanup the import runs next keeps the list type.
    expect(cleanPastedHtml(html)).toMatch(/<ol type="a">/);
  });

  it('a lettered list nested in a numbered one', async () => {
    const file = await docx(
      item('Eitt', '1') +
        item('stafliður a', '1', 1) +
        item('stafliður b', '1', 1) +
        item('Tvö', '1'),
      numberingXml(
        { '1': [{ fmt: 'decimal', text: '%1.' }, { fmt: 'lowerLetter' }] },
        { '1': { abstract: '1' } },
      ),
    );
    expect(await prepareWordDocument(file)).toBe(
      '<ol><li>Eitt<ol type="a"><li>stafliður a</li><li>stafliður b</li></ol></li>' +
        '<li>Tvö</li></ol>',
    );
  });

  it('a roman list', async () => {
    const file = await docx(
      item('fyrsti', '1') + item('annar', '1'),
      numberingXml(
        { '1': [{ fmt: 'lowerRoman' }] },
        { '1': { abstract: '1' } },
      ),
    );
    expect(await prepareWordDocument(file)).toBe(
      '<ol type="i"><li>fyrsti</li><li>annar</li></ol>',
    );
  });
});
