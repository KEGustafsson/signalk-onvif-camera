/* ------------------------------------------------------------------
* node-onvif - soap.js
*
* Copyright (c) 2016-2018, Futomi Hatano, All rights reserved.
* Released under the MIT license
* Date: 2018-08-13
 * ---------------------------------------------------------------- */
'use strict';
import type { OnvifSoapLike, RequestSoapParams, SoapCommandResult, UnknownRecord } from '../types';

const mXml2Js = require('xml2js') as typeof import('xml2js');
const mCrypto = require('crypto') as typeof import('crypto');
const { httpRequest, RepeatedRequestError, UnauthorizedError } = require('./http-client') as typeof import('./http-client');

// Generous for any SOAP message, yet small enough to keep a misbehaving camera
// from exhausting the server's memory.
const MAX_RESPONSE_SIZE = 4 * 1024 * 1024;

// Unlike a relative move or a new preset, for example, these have the same effect
// when a camera carries them out twice.
const REPEATABLE_METHODS = /^(?:Get\w+|ContinuousMove|AbsoluteMove|Stop|GotoPreset|GotoHomePosition)$/;

interface OnvifSoapState extends OnvifSoapLike {
  HTTP_TIMEOUT: number;
  _request(oxaddr: URL, soap: string, isRepeatable: boolean): Promise<{ xml: string; isRepeated: boolean }>;
  _parseResponseResult(methodName: string, response: UnknownRecord): UnknownRecord | null;
  _getFaultCode(response: UnknownRecord): string;
  _getFaultReason(response: UnknownRecord): string;
  _createSoapUserToken(diff: number | undefined, user: string, pass?: string): string;
  _createNonce(digit: number): Buffer;
  _getTypeOfValue(value: unknown): string;
}

interface OnvifSoapConstructor {
  new (): OnvifSoapState;
  prototype: OnvifSoapState;
}

function getChild(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as UnknownRecord)[name] : undefined;
}

// Cameras report wrong credentials as an HTTP status, a fault code or only in
// the text of a fault.
function createCameraError(message: string, details: string, isRepeated: boolean): Error {
  const options = isRepeated ? { cause: new RepeatedRequestError('The first answer was lost') } : undefined;
  return /^401\b|not\s*authori[sz]ed|unauthori[sz]ed|authori[sz]ation (failed|required)|failed authentication/i.test(details)
    ? new UnauthorizedError(message, options)
    : new Error(message, options);
}

// The text of an element, which xml2js represents as a string, as an object when
// the element has attributes, or as an array when it is repeated.
function getText(value: unknown): string {
  const first = Array.isArray(value) ? value[0] : value;
  const text = typeof first === 'string' ? first : getChild(first, '_');
  return typeof text === 'string' ? text.trim() : '';
}

/* ------------------------------------------------------------------
* Constructor: OnvifSoap()
* ---------------------------------------------------------------- */
const OnvifSoap = function (this: OnvifSoapState) {
  this.HTTP_TIMEOUT = 3000; // ms
} as unknown as OnvifSoapConstructor;

/* ------------------------------------------------------------------
* Method: parse(soap)
* ---------------------------------------------------------------- */
OnvifSoap.prototype.parse = function (this: OnvifSoapState, soap: string) {
  const promise = new Promise<UnknownRecord>((resolve, reject) => {
    const opts = {
      'explicitRoot'     : false,
      'explicitArray'    : false,
      'ignoreAttrs'      : false, // Never change to `true`
      'tagNameProcessors': [function (name: string) {
        const m = name.match(/^([^:]+):([^:]+)$/);
        return (m ? m[2] : name);
      }]
    };
    mXml2Js.parseString(soap, opts, (error: Error | null, result: UnknownRecord) => {
      if(error) {
        reject(error);
      } else {
        resolve(result);
      }
    });
  });
  return promise;
};

/* ------------------------------------------------------------------
* Method: requestCommand(oxaddr, method_name, soap)
*
* The credentials for HTTP authentication are taken from the oxaddr URL.
* ---------------------------------------------------------------- */
OnvifSoap.prototype.requestCommand = function (this: OnvifSoapState, oxaddr: URL, method_name: string, soap: string) {
  const promise = new Promise<SoapCommandResult>((resolve, reject) => {
    let xml = '';
    let isRepeated = false;
    this._request(oxaddr, soap, REPEATABLE_METHODS.test(method_name)).then((res) => {
      ({ xml, isRepeated } = res);
      return this.parse(xml);
    }).then((result: UnknownRecord) => {
      const fault = this._getFaultReason(result);
      if(fault) {
        reject(createCameraError(fault, `${fault} ${this._getFaultCode(result)}`, isRepeated));
      } else {
        const parsed = this._parseResponseResult(method_name, result);
        if(parsed) {
          const res = {
            'soap'     : xml,
            'converted': result,
            'data': parsed
          };
          resolve(res);
        } else {
          const err = new Error('The device seems to not support the ' + method_name + '() method.');
          reject(err);
        }
      }
    }).catch((error) => {
      reject(error);
    });
  });
  return promise;
};

OnvifSoap.prototype._parseResponseResult = function (method_name: string, res: UnknownRecord): UnknownRecord | null {
  const s0 = getChild(res, 'Body');
  if(!s0 || typeof s0 !== 'object') {return null;}
  if((method_name + 'Response') in s0) {
    return s0 as UnknownRecord;
  } else {
    return null;
  }
};

// Most cameras authenticate the UsernameToken in the SOAP header, but newer ones
// may demand HTTP Digest authentication instead. httpRequest() supports those by
// answering the challenge they respond with.
OnvifSoap.prototype._request = async function (this: OnvifSoapState, oxaddr: URL, soap: string, isRepeatable: boolean) {
  let response;
  try {
    response = await httpRequest({
      url: oxaddr,
      method: 'POST',
      headers: { 'Content-Type': 'application/soap+xml; charset=utf-8;' },
      body: soap,
      isRepeatable,
      user: decodeURIComponent(oxaddr.username),
      pass: decodeURIComponent(oxaddr.password),
      timeout: this.HTTP_TIMEOUT,
      deadline: this.HTTP_TIMEOUT * 3,
      maxSize: MAX_RESPONSE_SIZE,
      // ONVIF has a digest of its own, so no camera needs the bare password.
      allowBasicAuth: oxaddr.protocol === 'https:'
    });
  } catch (error) {
    throw new Error('Network Error: ' + (error as Error).message, { cause: error });
  }

  const xml = response.body.toString('utf8');
  const isRepeated = response.isRepeated === true;
  if(response.statusCode === 200) {
    return { xml, isRepeated };
  }

  const status = `${response.statusCode} ${response.statusMessage}`;
  const [reason, code] = await this.parse(xml).then((parsed) => [this._getFaultReason(parsed), this._getFaultCode(parsed)], () => ['', '']);
  throw createCameraError(reason ? `${status} - ${reason}` : status, `${status} ${reason} ${code}`, isRepeated);
};

OnvifSoap.prototype._getFaultCode = function (r: UnknownRecord): string {
  const code = getChild(getChild(getChild(r, 'Body'), 'Fault'), 'Code');
  const subcode = getChild(code, 'Subcode');
  return [code, subcode, getChild(subcode, 'Subcode')]
    .map((element) => getText(getChild(element, 'Value')))
    .filter(Boolean)
    .join(' ');
};

OnvifSoap.prototype._getFaultReason = function (r: UnknownRecord): string {
  const fault = getChild(getChild(r, 'Body'), 'Fault');
  return getText(getChild(getChild(fault, 'Reason'), 'Text'))
    || this._getFaultCode(r)
    || getText(getChild(fault, 'faultstring')) // SOAP 1.1
    || (fault ? 'The camera reported an unspecified fault' : '');
};

/* ------------------------------------------------------------------
* Method: createRequestSoap(params)
* - params:
*   - body: description in the <s:Body>
*   - xmlns: a list of xmlns attributes used in the body
*       e.g., xmlns:tds="http://www.onvif.org/ver10/device/wsdl"
*   - diff: Time difference [ms]
*   - user: user name
*   - pass: password
* ---------------------------------------------------------------- */
OnvifSoap.prototype.createRequestSoap = function (this: OnvifSoapState, params: RequestSoapParams): string {
  let soap = '';
  soap += '<?xml version="1.0" encoding="UTF-8"?>';
  soap += '<s:Envelope';
  soap += '  xmlns:s="http://www.w3.org/2003/05/soap-envelope"';
  if(params.xmlns && Array.isArray(params.xmlns)) {
    params.xmlns.forEach((ns) => {
      soap += ' ' + ns;
    });
  }
  soap += '>';
  soap += '<s:Header>';
  if(params.user) {
    soap += this._createSoapUserToken(params.diff, params.user, params.pass);
  }
  soap += '</s:Header>';
  soap += '<s:Body>' + params.body + '</s:Body>';
  soap += '</s:Envelope>';

  soap = soap.replace(/>\s+</g, '><');
  return soap;
};

OnvifSoap.prototype._createSoapUserToken = function (this: OnvifSoapState, diff: number | undefined, user: string, pass?: string): string {
  if(!diff) {diff = 0;}
  if(!pass) {pass = '';}
  const date = (new Date(Date.now() + diff)).toISOString();
  const nonce_buffer = this._createNonce(16);
  const nonce_base64 = nonce_buffer.toString('base64');
  const shasum = mCrypto.createHash('sha1');
  shasum.update(Buffer.concat([nonce_buffer, Buffer.from(date), Buffer.from(pass)]));
  const digest = shasum.digest('base64');
  let soap = '';
  soap += '<Security s:mustUnderstand="1" xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">';
  soap += '  <UsernameToken>';
  soap += '    <Username>' + this.escapeXml(user) + '</Username>';
  soap += '    <Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">' + digest + '</Password>';
  soap += '    <Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">' + nonce_base64 + '</Nonce>';
  soap += '    <Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">' + date + '</Created>';
  soap += '  </UsernameToken>';
  soap += '</Security>';
  return soap;
};

OnvifSoap.prototype._createNonce = function (digit: number): Buffer {
  return mCrypto.randomBytes(digit);
};

OnvifSoap.prototype.escapeXml = function (str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
};

/* ------------------------------------------------------------------
* Method: isInvalidValue(value, type, allow_empty)
* - type: 'undefined', 'null', 'array', 'integer', 'float', 'boolean', 'object'
* ---------------------------------------------------------------- */
OnvifSoap.prototype.isInvalidValue = function (this: OnvifSoapState, value: unknown, type: string, allow_empty?: boolean): string {
  const vt = this._getTypeOfValue(value);
  if(type === 'float') {
    if(!vt.match(/^(float|integer)$/)) {
      return 'The type of the value must be "' + type + '".';
    }
  } else {
    if(vt !== type) {
      return 'The type of the value must be "' + type + '".';
    }
  }

  if(!allow_empty) {
    if(vt === 'array' && Array.isArray(value) && value.length === 0) {
      return 'The value must not be an empty array.';
    } else if(vt === 'string' && value === '') {
      return 'The value must not be an empty string.';
    }
  }
  if(typeof(value) === 'string') {
    if(value.match(/[^\x20-\x7e]/)) {
      return 'The value must consist of ascii characters.';
    }
    if(value.match(/[<>]/)) {
      return 'Invalid characters were found in the value ("<", ">")';
    }
  }
  return '';
};

// Unlike other values, credentials may contain any character: they are escaped
// when they are written into a message.
OnvifSoap.prototype.isInvalidCredential = function (value: unknown): string {
  return value === undefined || typeof value === 'string' ? '' : 'The type of the value must be "string".';
};

OnvifSoap.prototype._getTypeOfValue = function (value: unknown): string {
  if(value === undefined) {
    return 'undefined';
  } else if(value === null) {
    return 'null';
  } else if(Array.isArray(value)) {
    return 'array';
  }
  const t = typeof(value);
  if(t === 'boolean') {
    return 'boolean';
  } else if(t === 'string') {
    return 'string';
  } else if(t === 'number') {
    if((value as number) % 1 === 0) {
      return 'integer';
    } else {
      return 'float';
    }
  } else if(t === 'object') {
    if(Object.prototype.toString.call(value) === '[object Object]') {
      return 'object';
    } else {
      return 'unknown';
    }
  } else {
    return 'unknown';
  }
};

module.exports = new OnvifSoap();
