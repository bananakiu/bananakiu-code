const maxWords = 45;
const maxCodeUnits = 320;

const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
const words = new Intl.Segmenter(undefined, { granularity: "word" });
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function countWords(text: string): number {
  let count = 0;
  for (const part of words.segment(text)) {
    if (part.isWordLike) count += 1;
  }
  return count;
}

function splitLongSentence(sentence: string, chunks: string[]): void {
  let chunk = "";
  let wordCount = 0;

  function flush() {
    const spoken = chunk.trim();
    if (spoken) chunks.push(spoken);
    chunk = "";
    wordCount = 0;
  }

  function append(text: string, count: number) {
    if (chunk.length + text.length > maxCodeUnits || wordCount + count > maxWords) flush();
    chunk += text;
    wordCount += count;
  }

  for (const part of words.segment(sentence)) {
    if (part.segment.length <= maxCodeUnits) {
      append(part.segment, part.isWordLike ? 1 : 0);
      continue;
    }

    flush();
    for (const { segment } of graphemes.segment(part.segment)) {
      if (segment.length <= maxCodeUnits) {
        append(segment, 0);
      } else {
        // A pathological grapheme can itself exceed the cap. Keep its code points intact.
        for (const codePoint of segment) append(codePoint, 0);
      }
    }
    flush();
  }
  flush();
}

function appendReadAloudParagraph(paragraph: string, chunks: string[]): void {
  let chunk = "";
  let wordCount = 0;
  for (const { segment } of sentences.segment(paragraph.trim())) {
    const count = countWords(segment);
    if (chunk.length + segment.length > maxCodeUnits || wordCount + count > maxWords) {
      if (chunk) chunks.push(chunk.trim());
      chunk = "";
      wordCount = 0;
    }

    if (segment.trim().length > maxCodeUnits || count > maxWords) {
      splitLongSentence(segment.trim(), chunks);
    } else {
      chunk += segment;
      wordCount += count;
    }
  }
  if (chunk) chunks.push(chunk.trim());
}

function fitsReadAloudChunk(text: string) {
  return text.length <= maxCodeUnits && countWords(text) <= maxWords;
}

export function splitReadAloudText(text: string): string[] {
  const chunks: string[] = [];
  for (const paragraph of text.split(/(?:\r\n|[\n\r\u2028])[\t ]*(?:\r\n|[\n\r\u2028])|\u2029/u)) {
    const source = paragraph.trim();
    const items = numberedPassage(source);
    if (!items) {
      appendReadAloudParagraph(source, chunks);
      continue;
    }
    let chunkStart = 0;
    for (const [index, item] of items.entries()) {
      const end = items[index + 1]?.start ?? source.length;
      const candidate = source.slice(chunkStart, end).trim();
      if (fitsReadAloudChunk(candidate)) continue;
      const preceding = source.slice(chunkStart, item.start).trim();
      if (preceding) chunks.push(preceding);
      if (fitsReadAloudChunk(source.slice(item.start, end).trim())) {
        chunkStart = item.start;
      } else {
        appendReadAloudParagraph(source.slice(item.start, end), chunks);
        chunkStart = end;
      }
    }
    const last = source.slice(chunkStart).trim();
    if (last) chunks.push(last);
  }
  return chunks;
}

export function isTinyReadAloudSpan(text: string): boolean {
  return countWords(text) <= 8;
}

export function splitReadAloudRetry(text: string): string[] {
  if (isTinyReadAloudSpan(text)) return [text];

  const middle = text.length / 2;
  const items = numberedPassage(text);
  if (items && items.length > 1) {
    const boundary = items
      .slice(1)
      .reduce((nearest, item) =>
        Math.abs(item.start - middle) < Math.abs(nearest.start - middle) ? item : nearest,
      );
    return [text.slice(0, boundary.start).trim(), text.slice(boundary.start).trim()];
  }
  const sentenceBreaks = [...sentences.segment(text)].slice(1).map(({ index }) => index);
  const clauseBreaks = [...text.matchAll(/(?:[,;:，、；：]|[—–])[^\S\r\n]+|[\r\n]+/gu)].map(
    (match) => match.index + match[0].length,
  );
  const wordBreaks = [...text.matchAll(/(?<=[\p{L}\p{M}\p{N}])[^\S\r\n]+(?=[\p{L}\p{N}])/gu)].map(
    (match) => match.index + match[0].length,
  );
  for (const breaks of [sentenceBreaks, clauseBreaks, wordBreaks]) {
    const nearest = breaks
      .filter((index) => Math.abs(index - middle) <= middle / 2)
      .sort((left, right) => Math.abs(left - middle) - Math.abs(right - middle));
    for (const index of nearest) {
      const left = text.slice(0, index).trim();
      const right = text.slice(index).trim();
      if (countWords(left) > 0 && countWords(right) > 0) return [left, right];
    }
  }
  return [text];
}

const proseWord = /[\p{L}\p{M}]+(?:['-][\p{L}\p{M}]+)*/u;
const proseTerm = `(?:${proseWord.source}|[0-9]+(?:\\.[0-9]+)?)`;
const proseToken = new RegExp(`^"?${proseTerm}[,.!?;:]*"?$`, "u");
const cjkBoundary =
  /(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])([。！？、，；：])/gu;

function foldProseWord(word: string): string {
  const [first, ...rest] = word;
  const tail = rest.join("");
  return first !== undefined && tail === tail.toLowerCase() && rest.length > 0
    ? word.toLowerCase()
    : word;
}

function normalizeProse(text: string, ignoreEnding = true): string | null {
  const normalized = text
    .normalize("NFC")
    .replace(/[‘’]/gu, "'")
    .replace(/[“”«»「」]/gu, '"')
    .replace(/(?<=[\p{L}\p{M}])[‐‑](?=\p{L})/gu, "-")
    .replace(cjkBoundary, "$1 ")
    .replace(/[。！？、，；：]/gu, (mark) => {
      const index = "。！？、，；：".indexOf(mark);
      return ".!?,,;:".charAt(index);
    })
    .trim();
  const tokens = normalized.split(/\s+/u);
  if (!tokens.every((token) => proseToken.test(token) || /^[—–]$/u.test(token))) return null;
  // Keep line breaks in fragments where all words could be single-letter identifiers.
  if (/[\r\n]/u.test(text) && !tokens.some((token) => /[\p{L}\p{M}]{2}/u.test(token))) {
    return null;
  }
  const prose = tokens.map((token) => token.replace(proseWord, foldProseWord)).join(" ");
  return ignoreEnding && !/^[0-9.]+$/u.test(prose)
    ? prose.replace(/(?<=[\p{L}\p{M}])[.!?]+(?="?$)|(?<=\d)\.(?="?$)/u, "")
    : prose;
}

function matchesProse(source: string, transcript: string, ignoreEnding = true): boolean {
  if (source === transcript) return true;
  const expected = normalizeProse(source, ignoreEnding);
  return expected !== null && expected === normalizeProse(transcript, ignoreEnding);
}

const smallNumberNames = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
];
const tensNames = [
  "",
  "",
  "twenty",
  "thirty",
  "forty",
  "fifty",
  "sixty",
  "seventy",
  "eighty",
  "ninety",
];
const listNumberNames = new Map(
  Array.from({ length: 99 }, (_, index): [string, number] => {
    const number = index + 1;
    const units = number % 10;
    const tens = tensNames[Math.floor(number / 10)];
    const name =
      smallNumberNames[number] ?? (units === 0 ? tens : `${tens}-${smallNumberNames[units]}`) ?? "";
    return [name, number];
  }),
);
const numberLabelText = `[1-9][0-9]{0,2}|${[...listNumberNames.keys()].join("|")}`;
const numberedLabel = new RegExp(
  `(?:^|[ \t]+|(?<=\\.))(?<label>${numberLabelText})\\.(?![ \t]+(?:${numberLabelText})\\.)[ \t]+`,
  "giu",
);

function numberedPassage(
  text: string,
): ReadonlyArray<{ number: number; body: string; start: number }> | null {
  const items: Array<{ number: number; body: string; start: number }> = [];
  let current: { number: number; bodyStart: number; start: number } | undefined;
  for (const match of text.matchAll(numberedLabel)) {
    const label = match.groups?.label;
    if (label === undefined) return null;
    const number = listNumberNames.get(label.toLowerCase()) ?? Number(label);
    if (current === undefined) {
      if (match.index !== 0) return null;
    } else {
      if (number !== current.number + 1) return null;
      const body = text.slice(current.bodyStart, match.index).trim();
      if (body.length === 0) return null;
      items.push({ number: current.number, body, start: current.start });
    }
    current = { number, start: match.index, bodyStart: match.index + match[0].length };
  }
  if (current === undefined) return null;
  const body = text.slice(current.bodyStart).trim();
  if (body.length === 0) return null;
  items.push({ number: current.number, body, start: current.start });
  return items;
}

function matchesNumberedPassage(
  source: string,
  transcript: string,
  matchesBody: (source: string, transcript: string) => boolean,
): boolean {
  // Equivalent English numbers are only safe in explicit, consecutive list labels.
  const expectedItems = numberedPassage(source);
  const spokenItems = numberedPassage(transcript);
  return (
    expectedItems !== null &&
    spokenItems !== null &&
    expectedItems.length === spokenItems.length &&
    expectedItems.every(({ number, body }, index) => {
      const item = spokenItems[index];
      return item !== undefined && item.number === number && matchesBody(body, item.body);
    })
  );
}

export function matchesReadAloudText(source: string, transcript: string): boolean {
  const expected = source.trim();
  const spoken = transcript.trim();
  if (!expected || !spoken) return false;
  return matchesProse(source, transcript) || matchesNumberedPassage(expected, spoken, matchesProse);
}

const digitNames = smallNumberNames.slice(0, 10);
const digitWord = `(?:${digitNames.join("|")})`;
const spokenDigitSuffix = new RegExp(` (?<digits>${digitWord}(?: ${digitWord}){2,11})$`, "iu");
const writtenDigitSuffix = / (?<digits>[0-9]{3,12})$/u;
const identifierLetterSuffix = / (?<letters>(?:[A-Z] ){1,7}[A-Z]|[A-Z]{2,8})$/u;

function readSpokenIdentifier(text: string) {
  const body = text.replace(/\s+/gu, " ").replace(/(?<=\p{L})[.!?]+$|(?<=\d)\.$/u, "");
  const spoken = spokenDigitSuffix.exec(body);
  const match = spoken ?? writtenDigitSuffix.exec(body);
  const digitText = match?.groups?.digits;
  if (!match || digitText === undefined) return null;
  const prefix = body.slice(0, match.index);
  const identifier = identifierLetterSuffix.exec(prefix);
  const beforeIdentifier = identifier ? prefix.slice(0, identifier.index) : prefix;
  const normalizedPrefix = normalizeProse(beforeIdentifier, false);
  if (normalizedPrefix === null) return null;
  return {
    prefix: normalizedPrefix,
    letters: identifier?.groups?.letters?.replaceAll(" ", "") ?? "",
    digits: spoken
      ? digitText
          .toLowerCase()
          .split(" ")
          .map((name) => digitNames.indexOf(name))
          .join("")
      : digitText,
  };
}

function matchesRecordedIdentifier(source: string, transcript: string): boolean {
  const expected = readSpokenIdentifier(source);
  const spoken = readSpokenIdentifier(transcript);
  return (
    expected !== null &&
    spoken !== null &&
    expected.prefix === spoken.prefix &&
    expected.letters === spoken.letters &&
    expected.digits === spoken.digits
  );
}

const acousticListLabel = new RegExp(
  `(?:^|(?<=\\s)|(?<=\\p{L}\\.))(?<label>${numberLabelText})[.,]?\\s+`,
  "giu",
);

function matchesAcousticNumberedPassage(source: string, transcript: string): boolean {
  const items = numberedPassage(source);
  if (!items) return false;
  const labels = [...transcript.matchAll(acousticListLabel)].flatMap((match) => {
    const label = match.groups?.label;
    return label === undefined
      ? []
      : [
          {
            number: listNumberNames.get(label.toLowerCase()) ?? Number(label),
            start: match.index,
            end: match.index + match[0].length,
          },
        ];
  });
  const first = labels[0];
  if (!first || first.start !== 0 || first.number !== items[0]?.number) return false;

  let bodyStart = first.end;
  for (const [index, item] of items.entries()) {
    const next = items[index + 1];
    const matchesBody = (end: number, beforeLabel: boolean) => {
      const body = transcript.slice(bodyStart, end).trim();
      const spoken = beforeLabel && !item.body.endsWith(",") ? body.replace(/,$/u, "") : body;
      return (
        matchesProse(item.body, spoken) ||
        matchesAcousticProse(item.body, spoken) ||
        matchesRecordedIdentifier(item.body, spoken)
      );
    };
    if (!next) return matchesBody(transcript.length, false);
    const boundary = labels.find(
      (label) =>
        label.start > bodyStart && label.number === next.number && matchesBody(label.start, true),
    );
    if (!boundary) return false;
    bodyStart = boundary.end;
  }
  return false;
}

const doubleQuotes = /["“”«»「」]/gu;
const acousticQuote = new RegExp(
  `(?:^|(?<=\\s))"(?<words>${proseWord.source}(?:\\s+${proseWord.source})*[.!?]?)"(?=$|[\\s,.!?;:])`,
  "gu",
);
const quotedSource = /["“”«»「」]/u;
const coordinationWord = /^(?:and|but|or|nor)$/u;
const prosePauseWord = new RegExp(`^${proseWord.source}$`, "u");

function matchesAcousticProse(source: string, transcript: string): boolean {
  const candidate = quotedSource.test(source)
    ? transcript
    : transcript.replace(doubleQuotes, '"').replace(acousticQuote, "$<words>");
  const expected = normalizeProse(source)?.split(" ");
  const spoken = normalizeProse(candidate)?.split(" ");
  if (!expected || !spoken || expected.length !== spoken.length) return false;

  const sentenceBreaks = new Set<number>();
  let boundary = 0;
  for (const { segment } of [...sentences.segment(source)].slice(0, -1)) {
    const sentence = normalizeProse(segment, false);
    if (sentence === null) return false;
    boundary += sentence.split(" ").length;
    if (/[\p{L}\p{M}]{3,}\.$/u.test(segment.trimEnd())) sentenceBreaks.add(boundary - 1);
  }

  return expected.every((word, index) => {
    if (word === spoken[index]) return true;
    if (sentenceBreaks.has(index) && word.endsWith(".")) {
      return spoken[index] === word.slice(0, -1) + ",";
    }
    const nextWord = expected[index + 1];
    return (
      nextWord !== undefined &&
      coordinationWord.test(nextWord) &&
      /[\p{L}\p{M}]{2}/u.test(word) &&
      prosePauseWord.test(word) &&
      spoken[index] === word + ","
    );
  });
}

export function matchesReadAloudRecording(source: string, transcript: string): boolean {
  if (matchesReadAloudText(source, transcript)) return true;
  const expected = source.trim();
  const spoken = transcript.trim();
  const expectedSentences = [...sentences.segment(expected)];
  const spokenSentences = [...sentences.segment(spoken)];
  return (
    matchesAcousticProse(expected, spoken) ||
    matchesRecordedIdentifier(expected, spoken) ||
    (expectedSentences.length > 1 &&
      expectedSentences.length === spokenSentences.length &&
      expectedSentences.every(({ segment }, index) => {
        const other = spokenSentences[index]?.segment;
        if (other === undefined) return false;
        const left = segment.trim();
        const right = other.trim();
        const isLast = index === expectedSentences.length - 1;
        return (
          matchesProse(left, right, isLast) ||
          ((isLast || /[.!?]+$/u.exec(left)?.[0] === /[.!?]+$/u.exec(right)?.[0]) &&
            matchesRecordedIdentifier(left, right))
        );
      })) ||
    matchesAcousticNumberedPassage(expected, spoken)
  );
}
