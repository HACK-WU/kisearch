/**
 * filter/compiler.ts —— 结构化 Filter → zvec 类 SQL 字符串编译器
 *
 * 与设计文档对齐：S-02 §3 / §4a
 *
 * 规则：
 *   - 字段名白名单（仅 schema 已声明的 scalarFields + fts.field）
 *   - 字符串值单引号包裹，内部 ' → \'（反斜杠**不转义**，见 renderValue）
 *   - 数字/布尔原样输出
 *   - and/or 递归编译，括号保证优先级
 *   - ARRAY_STRING 字段用 contain_any / contain_all / not_contain_any
 *   - 单次 CONTAIN_* 最多 32 个值，超出自动分批（OR / AND / AND）
 *   - 嵌套深度上限 32，防 DoS
 *   - 空 and/or 数组、null/undefined/NaN 值 → InvalidFilterError
 *   - v1 不支持 {raw} 逃生口、不支持 IN、不提供通用 {not}（引擎不支持前缀式否定）
 */

import { InvalidFilterError } from '../errors.js';
import type { Filter, ScalarFieldDef, ScalarValue } from '../types.js';

const MAX_DEPTH = 32;

/** 单次 `CONTAIN_ANY/ALL` 的值个数上限（引擎硬限制，超出报 "no more than 32"）。 */
export const MAX_CONTAIN_VALUES = 32;

/**
 * 编译产物长度上限。
 *
 * 超出说明条件数已到数百量级（典型：`contain_any` 传了数百个标签），
 * 报错而非静默产出超长表达式——引擎对超长 filter 的行为未经验证。
 *
 * ⚠️ 该上限作用于**整个编译产物**，不只 contain 类节点：标量字段的 `or` 堆积同样受限。
 * 业务侧构造大量 `or` 条件时应自行分批（参考 `vector-client.ts` 的 `CHUNK = 50`）。
 */
export const MAX_FILTER_LENGTH = 4000;

/** 包含式操作符集合，用于运行期识别（`.mjs`/JS 调用方不受 TS 联合类型保护）。 */
const CONTAIN_OPS = new Set(['contain_any', 'contain_all', 'not_contain_any']);

export function buildAllowedFields(
  scalarFields: ScalarFieldDef[],
  ftsField?: string,
): ReadonlySet<string> {
  const set = new Set<string>();
  for (const f of scalarFields) set.add(f.name);
  if (ftsField) set.add(ftsField);
  return set;
}

/**
 * @param scalarFields 用于判定字段是否为 `ARRAY_STRING`。省略时视为未声明任何数组字段，
 *   contain 类操作符会抛 `InvalidFilterError`（fail-loud，不会静默产出错误表达式）。
 */
export function compileFilter(
  filter: Filter,
  allowedFields: ReadonlySet<string>,
  scalarFields: ScalarFieldDef[] = [],
): string {
  const sql = compileNode(filter, allowedFields, scalarFields, 0);
  if (sql.length > MAX_FILTER_LENGTH) {
    throw new InvalidFilterError(
      `compiled filter is too long (${sql.length} > ${MAX_FILTER_LENGTH} chars)`,
      { data: { length: sql.length, limit: MAX_FILTER_LENGTH } },
    );
  }
  return sql;
}

function compileNode(
  node: Filter,
  allowedFields: ReadonlySet<string>,
  scalarFields: ScalarFieldDef[],
  depth: number,
): string {
  if (depth > MAX_DEPTH) {
    throw new InvalidFilterError(`filter nesting too deep (> ${MAX_DEPTH})`);
  }

  if ('and' in node) {
    if (node.and.length === 0) {
      throw new InvalidFilterError('and requires at least 1 clause');
    }
    const parts = node.and.map((c) => `(${compileNode(c, allowedFields, scalarFields, depth + 1)})`);
    return parts.join(' AND ');
  }

  if ('or' in node) {
    if (node.or.length === 0) {
      throw new InvalidFilterError('or requires at least 1 clause');
    }
    const parts = node.or.map((c) => `(${compileNode(c, allowedFields, scalarFields, depth + 1)})`);
    return parts.join(' OR ');
  }

  if ('values' in node) {
    return compileContain(node.field, node.op, node.values, allowedFields, scalarFields);
  }

  // 叶子比较节点
  const { field, op, value } = node;
  if (CONTAIN_OPS.has(op)) {
    // 用了 contain 类操作符却没带 values（缺字段或写成 value）：
    // 不能落到下面的标量分支——那里的 `assertNotArrayField` 会报"请改用 contain_any"，
    // 而调用方本来就在用 contain_any，提示完全错向。
    throw new InvalidFilterError(
      `"${op}" requires a "values" array, got: ${'value' in node ? 'value' : 'nothing'}`,
      { data: { field, op } },
    );
  }
  if (!allowedFields.has(field)) {
    throw new InvalidFilterError(
      `field "${field}" not declared in scalarFields`,
      { data: { field } },
    );
  }
  assertNotArrayField(field, scalarFields, op);
  validateValue(value, field);
  const sqlOp = op === '==' ? '=' : op;
  return `${field} ${sqlOp} ${renderValue(value)}`;
}

function compileContain(
  field: string,
  op: 'contain_any' | 'contain_all' | 'not_contain_any',
  values: string[],
  allowedFields: ReadonlySet<string>,
  scalarFields: ScalarFieldDef[],
): string {
  if (!allowedFields.has(field)) {
    throw new InvalidFilterError(
      `field "${field}" not declared in scalarFields`,
      { data: { field } },
    );
  }
  assertArrayField(field, scalarFields, op);
  assertStringArray(values, field);

  // 去重：重复值不增加约束（any / all / not_any 三者皆然），
  // 但会白占 32 值配额并把表达式撑长（40 个相同的值本可 1 批，不去重会拆成 2 批）
  const uniqueValues = [...new Set(values)];

  let fn: string;
  let joiner: string;
  if (op === 'contain_any') {
    fn = 'CONTAIN_ANY';
    joiner = ' OR ';   // "含其中任一" = 任一批命中即命中
  } else if (op === 'contain_all') {
    fn = 'CONTAIN_ALL';
    joiner = ' AND ';  // "全都含" = 每批都要满足
  } else if (op === 'not_contain_any') {
    fn = 'NOT CONTAIN_ANY';
    joiner = ' AND ';  // "都不含" = 每批都不含
  } else {
    // 不能落进某个默认分支：把 op 写错会静默变成相反的语义（如误匹配到 NOT CONTAIN_ANY）。
    // `.mjs` 与 JS 调用方不受 TS 联合类型保护，运行期必须显式拒绝。
    throw new InvalidFilterError(
      `unknown contain operator: ${JSON.stringify(op)}`,
      { data: { field, op } },
    );
  }

  const exprs: string[] = [];
  for (let i = 0; i < uniqueValues.length; i += MAX_CONTAIN_VALUES) {
    const chunk = uniqueValues.slice(i, i + MAX_CONTAIN_VALUES);
    exprs.push(`${field} ${fn} (${chunk.map(renderValue).join(',')})`);
  }
  // 括号不可省：无括号的 A OR B 与其他条件 AND 组合时优先级会变
  return exprs.length === 1 ? exprs[0] : `(${exprs.join(joiner)})`;
}

function assertArrayField(
  field: string,
  scalarFields: ScalarFieldDef[],
  op: string,
): void {
  const def = scalarFields.find((f) => f.name === field);
  if (!def) {
    // 白名单能过而这里查不到，说明调用方没传 scalarFields；不能静默当作标量处理
    throw new InvalidFilterError(
      `field "${field}" has no type info for "${op}" (scalarFields not provided)`,
      { data: { field } },
    );
  }
  if (def.dataType !== 'ARRAY_STRING') {
    throw new InvalidFilterError(
      `"${op}" requires ARRAY_STRING field, got "${field}": ${def.dataType}`,
      { data: { field, dataType: def.dataType } },
    );
  }
}

function assertNotArrayField(
  field: string,
  scalarFields: ScalarFieldDef[],
  op: string,
): void {
  const def = scalarFields.find((f) => f.name === field);
  if (def?.dataType === 'ARRAY_STRING') {
    throw new InvalidFilterError(
      `"${op}" cannot be used on ARRAY_STRING field "${field}", use contain_any/contain_all/not_contain_any`,
      { data: { field, dataType: def.dataType } },
    );
  }
}

function assertStringArray(values: unknown, field: string): void {
  if (!Array.isArray(values) || values.length === 0) {
    throw new InvalidFilterError(
      `contain filter for field "${field}" requires a non-empty values array`,
      { data: { field } },
    );
  }
  for (const v of values) {
    if (typeof v !== 'string') {
      throw new InvalidFilterError(
        `contain filter for field "${field}" requires string values, got: ${typeof v}`,
        { data: { field } },
      );
    }
    assertRenderableString(v, field);
  }
}

/**
 * 字符串值能否被引擎的 filter 语法表达。
 *
 * 引擎只认 `\'` 一种转义，因此两类值无论怎么写都无法表达（实测 lexer error）：
 *   - 以 `\` 结尾（`x\` → `'x\'` 把结尾引号转义掉了）
 *   - 反斜杠紧邻单引号（`a\'b` → `'a\\'b'`，值里的反斜杠丢失）
 * 这类值写库能成功但永远查不到，属静默孤儿数据，必须在编译期拦截。
 */
function assertRenderableString(value: string, field: string): void {
  if (value.endsWith('\\')) {
    throw new InvalidFilterError(
      `value ending with backslash cannot be expressed in filter: ${JSON.stringify(value)}`,
      { data: { field, value } },
    );
  }
  if (/\\'/.test(value)) {
    throw new InvalidFilterError(
      `value containing backslash before quote cannot be expressed in filter: ${JSON.stringify(value)}`,
      { data: { field, value } },
    );
  }
}

function validateValue(value: ScalarValue, field: string): void {
  if (value === null || value === undefined) {
    throw new InvalidFilterError(`filter value for field "${field}" is null/undefined`);
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new InvalidFilterError(`filter value for field "${field}" is NaN/Infinity`);
  }
  const t = typeof value;
  if (t !== 'string' && t !== 'number' && t !== 'boolean') {
    // 数组的 typeof 也是 'object'，直接报 object 会让人以为传了个普通对象
    const detail = Array.isArray(value) ? 'array' : t;
    throw new InvalidFilterError(
      `filter value for field "${field}" has unsupported type: ${detail}`
        + (Array.isArray(value) ? '，数组字段请用 contain_any/contain_all/not_contain_any' : ''),
      { data: { field, type: detail } },
    );
  }
  if (typeof value === 'string') assertRenderableString(value, field);
}

/**
 * 值渲染。
 *
 * 只转义 `'`，**不**对反斜杠做 `\\` 双写 —— zvec 里反斜杠不是转义字符，
 * 双写会让 `C:\path\doc` 这类值查不到（实测）。末尾 `\` 已在校验期拦截。
 */
function renderValue(value: ScalarValue): string {
  if (typeof value === 'string') {
    return `'${value.replace(/'/g, "\\'")}'`;
  }
  if (typeof value === 'number') return String(value);
  return value ? 'true' : 'false';
}