import Ajv from 'ajv';
import Ajv2019 from 'ajv/dist/2019.js';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { JsonRecord } from './types';

/** MCP defaults to JSON Schema 2020-12; retain explicit draft-07/2019 schemas too. */
export function compileToolSchema(schema: JsonRecord, source = 'MCP'): (args: JsonRecord) => void {
  const dialect = schema.$schema;
  const Validator = typeof dialect === 'string' && /draft-0[67]/.test(dialect) ? Ajv
    : typeof dialect === 'string' && dialect.includes('2019-09') ? Ajv2019 : Ajv2020;
  // A fresh validator per route prevents another server's $id from substituting its schema.
  const ajv = new Validator({
    strict: false, validateSchema: true, allErrors: false,
    useDefaults: false, coerceTypes: false, removeAdditional: false, ownProperties: true
  });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  if ((validate as { $async?: boolean }).$async) throw new Error(`Asynchronous ${source} input schemas are not supported.`);
  return args => {
    if (!validate(args)) throw new Error(`Invalid ${source} arguments: ${ajv.errorsText(validate.errors)}`);
  };
}
