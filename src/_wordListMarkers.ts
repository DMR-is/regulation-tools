/*
  Word's lettered and roman list numbering, kept through the .docx import.

  mammoth reads a list level's format (`w:numFmt`) only to tell bullets
  from numbers, so a list Word shows as "a) b) c)" comes out as a plain
  `<ol>` and the editor numbers it 1, 2, 3. Before mammoth reads the file,
  `addWordListMarkers` writes each lettered or roman item's marker ("a) ",
  "iv) ") as text at the start of its paragraph, counting as Word does.
  `fixAlphabeticalLists` then turns the markers into the list's `type` and
  takes them out of the text again.

  Numbered (decimal) and bulleted items are counted but get no marker.
  Anything this cannot read leaves the file as it was.

  Internal module, not exported from the package entry points.
*/

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const XML = 'http://www.w3.org/XML/1998/namespace';
const REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';

type Level = { fmt: string; start: number };
type Num = {
  abstractId: string;
  /** Levels the `w:num` restarts (`w:startOverride`), by level. */
  starts: Map<number, number>;
  /** Levels the `w:num` redefines (a `w:lvl` inside `w:lvlOverride`). */
  levels: Map<number, Level>;
};
type StyleNumbering = { numId?: string; ilvl?: number; basedOn?: string };

// ---------------------------------------------------------------------------

const children = (elm: Element | null | undefined, name: string) =>
  elm
    ? Array.from(elm.children).filter(
        (c) => c.namespaceURI === W && c.localName === name,
      )
    : [];

const child = (elm: Element | null | undefined, name: string) =>
  children(elm, name)[0];

const val = (elm: Element | null | undefined, name = 'val') =>
  elm?.getAttributeNS(W, name) ?? undefined;

const int = (value: string | undefined) => {
  const n = value != null ? parseInt(value, 10) : NaN;
  return isNaN(n) ? undefined : n;
};

const parseXml = (xml: string) => {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  return doc.getElementsByTagName('parsererror').length ? undefined : doc;
};

// ---------------------------------------------------------------------------

const ROMANS = [
  [1000, 'm'],
  [900, 'cm'],
  [500, 'd'],
  [400, 'cd'],
  [100, 'c'],
  [90, 'xc'],
  [50, 'l'],
  [40, 'xl'],
  [10, 'x'],
  [9, 'ix'],
  [5, 'v'],
  [4, 'iv'],
  [1, 'i'],
] as const;

const toRoman = (n: number) =>
  ROMANS.reduce((out, [value, numeral]) => {
    while (n >= value) {
      out += numeral;
      n -= value;
    }
    return out;
  }, '');

/** Word's letters: a…z, then aa…zz, aaa… */
const toLetters = (n: number) =>
  String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.ceil(n / 26));

/** The marker Word shows for item `n` of a level, if it gets one here. */
const markerFor = (fmt: string, n: number): string | undefined => {
  if (n < 1) {
    return undefined;
  }
  switch (fmt) {
    case 'lowerLetter':
      return toLetters(n);
    case 'upperLetter':
      return toLetters(n).toUpperCase();
    case 'lowerRoman':
      return toRoman(n);
    case 'upperRoman':
      return toRoman(n).toUpperCase();
  }
  return undefined;
};

// ---------------------------------------------------------------------------

const readLevel = (lvl: Element): Level => ({
  fmt: val(child(lvl, 'numFmt')) || 'decimal',
  start: int(val(child(lvl, 'start'))) ?? 0,
});

const readNumbering = (doc: Document) => {
  const abstracts = new Map<string, Map<number, Level>>();
  const nums = new Map<string, Num>();
  const root = doc.documentElement;

  children(root, 'abstractNum').forEach((abstractNum) => {
    const levels = new Map<number, Level>();
    children(abstractNum, 'lvl').forEach((lvl) => {
      levels.set(int(val(lvl, 'ilvl')) ?? 0, readLevel(lvl));
    });
    abstracts.set(val(abstractNum, 'abstractNumId') || '', levels);
  });

  children(root, 'num').forEach((num) => {
    const starts = new Map<number, number>();
    const levels = new Map<number, Level>();
    children(num, 'lvlOverride').forEach((override) => {
      const ilvl = int(val(override, 'ilvl')) ?? 0;
      const lvl = child(override, 'lvl');
      if (lvl) {
        levels.set(ilvl, readLevel(lvl));
      }
      const start = int(val(child(override, 'startOverride')));
      if (start != null) {
        starts.set(ilvl, start);
      }
    });
    nums.set(val(num, 'numId') || '', {
      abstractId: val(child(num, 'abstractNumId')) || '',
      starts,
      levels,
    });
  });

  return { abstracts, nums };
};

/** Paragraph styles that number their paragraphs (Word's "List Number"…). */
const readStyles = (doc: Document | undefined) => {
  const styles = new Map<string, StyleNumbering>();
  children(doc?.documentElement, 'style').forEach((style) => {
    if (val(style, 'type') !== 'paragraph') {
      return;
    }
    const numPr = child(child(style, 'pPr'), 'numPr');
    styles.set(val(style, 'styleId') || '', {
      numId: val(child(numPr, 'numId')),
      ilvl: int(val(child(numPr, 'ilvl'))),
      basedOn: val(child(style, 'basedOn')),
    });
  });
  return styles;
};

/** A style's numbering, inherited through `w:basedOn`. */
const styleNumbering = (
  styles: Map<string, StyleNumbering>,
  styleId: string | undefined,
) => {
  const result: StyleNumbering = {};
  for (let i = 0; styleId && i < 20; i++) {
    const style = styles.get(styleId);
    if (!style) {
      break;
    }
    result.numId ??= style.numId;
    result.ilvl ??= style.ilvl;
    styleId = style.basedOn;
  }
  return result;
};

// ---------------------------------------------------------------------------

/**
 * Adds the markers to a document part. Returns whether any were added.
 */
const markParagraphs = (
  doc: Document,
  numbering: ReturnType<typeof readNumbering>,
  styles: Map<string, StyleNumbering>,
) => {
  const { abstracts, nums } = numbering;
  /** Each list's running count per level, by abstract numbering. */
  const counters = new Map<string, Array<number | undefined>>();
  /** `w:num` levels whose `w:startOverride` has been applied. */
  const restarted = new Set<string>();
  let changed = false;

  Array.from(doc.getElementsByTagNameNS(W, 'p')).forEach((p) => {
    const pPr = child(p, 'pPr');
    const numPr = child(pPr, 'numPr');
    const fromStyle = styleNumbering(styles, val(child(pPr, 'pStyle')));
    const numId = val(child(numPr, 'numId')) ?? fromStyle.numId;
    const ilvl = int(val(child(numPr, 'ilvl'))) ?? fromStyle.ilvl ?? 0;
    const num = numId && numId !== '0' ? nums.get(numId) : undefined;
    const level =
      num && (num.levels.get(ilvl) || abstracts.get(num.abstractId)?.get(ilvl));
    if (!num || !level) {
      return;
    }

    const counts = counters.get(num.abstractId) || [];
    counters.set(num.abstractId, counts);
    const restartKey = numId + ':' + ilvl;
    const prev = counts[ilvl];
    if (num.starts.has(ilvl) && !restarted.has(restartKey)) {
      restarted.add(restartKey);
      counts[ilvl] = num.starts.get(ilvl)!;
    } else {
      counts[ilvl] = prev == null ? level.start : prev + 1;
    }
    // An item restarts the levels below it.
    counts.length = ilvl + 1;

    const marker = markerFor(level.fmt, counts[ilvl]!);
    if (!marker) {
      return;
    }
    const r = doc.createElementNS(W, 'w:r');
    const t = doc.createElementNS(W, 'w:t');
    t.setAttributeNS(XML, 'xml:space', 'preserve');
    t.textContent = marker + ') ';
    r.appendChild(t);
    p.insertBefore(r, pPr ? pPr.nextSibling : p.firstChild);
    changed = true;
  });

  return changed;
};

// ---------------------------------------------------------------------------

type Zip = import('jszip');

const readText = (zip: Zip, path: string) => zip.file(path)?.async('string');

/** The targets of a part's relationships, by relationship type. */
const readRels = async (zip: Zip, partPath: string) => {
  const slash = partPath.lastIndexOf('/');
  const dir = partPath.slice(0, slash + 1);
  const relsPath = dir + '_rels/' + partPath.slice(slash + 1) + '.rels';
  const xml = await readText(zip, relsPath);
  const doc = xml != null ? parseXml(xml) : undefined;
  const targets: Record<string, string> = {};
  Array.from(doc?.getElementsByTagName('Relationship') || []).forEach((rel) => {
    const type = rel.getAttribute('Type') || '';
    const target = rel.getAttribute('Target') || '';
    if (
      type.startsWith(REL_TYPE) &&
      rel.getAttribute('TargetMode') !== 'External'
    ) {
      targets[type.slice(REL_TYPE.length)] = target.startsWith('/')
        ? target.slice(1)
        : dir + target;
    }
  });
  return targets;
};

/**
 * Returns the .docx with the markers of its lettered and roman list items
 * written into their text, or the same buffer when there are none or the
 * file cannot be read.
 */
export async function addWordListMarkers(
  arrayBuffer: ArrayBuffer,
): Promise<ArrayBuffer> {
  try {
    // Loaded when a Word document is imported, not with the editor.
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(arrayBuffer);

    const docPath =
      (await readRels(zip, ''))['officeDocument'] || 'word/document.xml';
    const rels = await readRels(zip, docPath);
    const numberingXml = await readText(
      zip,
      rels['numbering'] || 'word/numbering.xml',
    );
    const documentXml = await readText(zip, docPath);
    if (numberingXml == null || documentXml == null) {
      return arrayBuffer;
    }
    const numberingDoc = parseXml(numberingXml);
    const doc = parseXml(documentXml);
    if (!numberingDoc || !doc) {
      return arrayBuffer;
    }
    const stylesXml = await readText(zip, rels['styles'] || 'word/styles.xml');
    const styles = readStyles(
      stylesXml != null ? parseXml(stylesXml) : undefined,
    );

    if (!markParagraphs(doc, readNumbering(numberingDoc), styles)) {
      return arrayBuffer;
    }
    zip.file(docPath, new XMLSerializer().serializeToString(doc));
    return await zip.generateAsync({ type: 'arraybuffer' });
  } catch (err) {
    console.error('Reading list numbering from the Word file failed:', err);
    return arrayBuffer;
  }
}
