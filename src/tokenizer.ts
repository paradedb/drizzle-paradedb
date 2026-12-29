type TokenizerArg = string | number | boolean;
type TokenizerOptions = Record<string, TokenizerArg>;

export type Tokenizer = {
  name: string;
  args?: readonly TokenizerArg[];
  options?: TokenizerOptions;
};

export function jsonDynamic(firstRule: string, ...rules: string[]): Tokenizer {
  return { name: "json_dynamic", args: [firstRule, ...rules] };
}

export function unicodeWords(options?: TokenizerOptions) {
  return { name: "unicode_words", args: [], options };
}

export function simple(options?: TokenizerOptions) {
  return { name: "simple", args: [], options };
}

export function icu(options?: TokenizerOptions) {
  return { name: "icu", args: [], options };
}

export function chineseCompatible(options?: TokenizerOptions) {
  return { name: "chinese_compatible", args: [], options };
}

export function jieba(options?: TokenizerOptions) {
  return { name: "jieba", args: [], options };
}

export function lindera(
  language: "chinese" | "japanese" | "korean",
  options?: TokenizerOptions,
) {
  return { name: "lindera", args: [language], options };
}

export function literal(options?: TokenizerOptions) {
  return { name: "literal", args: [], options };
}

export function literalNormalized(options?: TokenizerOptions) {
  return { name: "literal_normalized", args: [], options };
}

export function ngram(
  minGram: number,
  maxGram: number,
  options?: TokenizerOptions,
) {
  return { name: "ngram", args: [minGram, maxGram], options };
}

export function edgeNgram(
  minGram: number,
  maxGram: number,
  options?: TokenizerOptions,
) {
  return { name: "edge_ngram", args: [minGram, maxGram], options };
}

export function regexPattern(pattern: string, options?: TokenizerOptions) {
  return { name: "regex_pattern", args: [pattern], options };
}

export function sourceCode(options?: TokenizerOptions) {
  return { name: "source_code", args: [], options };
}

export function whitespace(options?: TokenizerOptions) {
  return { name: "whitespace", args: [], options };
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function render(
  { name, args = [], options }: Tokenizer,
  formatString: (value: string) => string,
) {
  if (!/^[a-z_][a-z_0-9]*$/.test(name))
    throw new Error("Invalid tokenizer name");
  const values = args.map((arg) =>
    typeof arg === "string" ? formatString(arg) : String(arg),
  );
  for (const [key, value] of Object.entries(options ?? {}))
    values.push(formatString(`${key}=${value}`));
  return values.length ? `${name}(${values.join(",")})` : name;
}

export function renderTokenizer(tokenizer: Tokenizer): string {
  return "pdb." + render(tokenizer, quote);
}

export function renderSearchTokenizer(tokenizer: Tokenizer): string {
  return render(tokenizer, String);
}
