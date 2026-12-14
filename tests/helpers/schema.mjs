// The part of JSON Schema that protocol/v2.schema.json uses.
import { readFileSync } from "node:fs";

export const schema = JSON.parse(readFileSync(new URL("../../protocol/v2.schema.json", import.meta.url), "utf8"));

const isType = {
  null: v => v === null,
  object: v => v !== null && typeof v === "object" && !Array.isArray(v),
  array: Array.isArray,
  string: v => typeof v === "string",
  boolean: v => typeof v === "boolean",
  integer: Number.isInteger,
};

export function valid(value, rule) {
  if (rule.$ref) return valid(value, schema.$defs[rule.$ref.replace("#/$defs/", "")]);
  if (rule.anyOf) return rule.anyOf.some(option => valid(value, option));
  if (rule.type && !isType[rule.type](value)) return false;
  if ("const" in rule && value !== rule.const) return false;
  if (rule.enum && !rule.enum.includes(value)) return false;
  if (rule.pattern && !new RegExp(rule.pattern).test(value)) return false;
  if ("minimum" in rule && value < rule.minimum) return false;
  if (rule.items && !value.every(item => valid(item, rule.items))) return false;
  if (rule.required && !rule.required.every(key => key in value)) return false;
  if (rule.properties) {
    for (const [key, item] of Object.entries(value)) {
      if (rule.properties[key]) {
        if (!valid(item, rule.properties[key])) return false;
      } else if (rule.additionalProperties === false) return false;
    }
  }
  return true;
}
