import { isNoResponse, isOutcomeUnknown } from '../lib/modules/http-client';
import type { OnvifSoapLike } from '../lib/types';
import { reuseConnections, startHttpServer } from './helpers/http-server';
import type { TestServer } from './helpers/http-server';

const soap = require('../lib/modules/soap') as OnvifSoapLike;

function envelope(body: string): string {
  return `<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"><s:Body>${body}</s:Body></s:Envelope>`;
}

describe('soap module', () => {
  reuseConnections();

  let server: TestServer | undefined;

  async function request(status: number, body: string): Promise<unknown> {
    server = await startHttpServer((_request, response) => {
      response.writeHead(status);
      response.end(body);
    });
    return soap.requestCommand(new URL(server.url + '/onvif/device_service'), 'GetThing', '<soap/>');
  }

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  test('returns the parsed response of a successful command', async () => {
    await expect(request(200, envelope('<x:GetThingResponse><x:Name>a</x:Name></x:GetThingResponse>')))
      .resolves.toMatchObject({ data: { GetThingResponse: { Name: 'a' } } });
  });

  test.each([
    ['a reason with attributes', '<s:Fault><s:Reason><s:Text xml:lang="en">Not allowed</s:Text></s:Reason></s:Fault>', 'Not allowed'],
    ['a plain reason', '<s:Fault><s:Reason><s:Text>Not allowed</s:Text></s:Reason></s:Fault>', 'Not allowed'],
    ['several translations', '<s:Fault><s:Reason><s:Text xml:lang="en">First</s:Text><s:Text xml:lang="fi">Toinen</s:Text></s:Reason></s:Fault>', 'First'],
    ['only codes', '<s:Fault><s:Code><s:Value>s:Sender</s:Value><s:Subcode><s:Value>ter:NotAuthorized</s:Value></s:Subcode></s:Code></s:Fault>', 's:Sender ter:NotAuthorized'],
    ['a SOAP 1.1 fault', '<s:Fault><faultcode>s:Client</faultcode><faultstring>Bad request</faultstring></s:Fault>', 'Bad request'],
    ['an empty fault', '<s:Fault/>', 'unsupported|unspecified|not support']
  ])('reports %s', async (_name, fault, message) => {
    await expect(request(200, envelope(fault))).rejects.toThrow(new RegExp(message));
  });

  test('combines the HTTP status with the fault reason', async () => {
    await expect(request(400, envelope('<s:Fault><s:Reason><s:Text xml:lang="en">Sender not authorized</s:Text></s:Reason></s:Fault>')))
      .rejects.toThrow('400 Bad Request - Sender not authorized');
  });

  test.each([
    [400, envelope('<s:Fault><s:Reason><s:Text>Busy</s:Text></s:Reason></s:Fault>')],
    [200, envelope('<s:Fault><s:Reason><s:Text>Busy</s:Text></s:Reason></s:Fault>')],
    [200, envelope('<OtherResponse/>')],
    [200, '<html>'],
    [500, 'oops']
  ])('knows that a camera may have carried out a command although it answers the second one with %d %s', async (status, body) => {
    let count = 0;
    server = await startHttpServer((_request, response) => {
      count += 1;
      if (count === 2) {
        // The connection was idle before, so this looks as if the camera had closed it.
        response.socket?.resetAndDestroy();
      } else {
        response.writeHead(count === 1 ? 200 : status);
        response.end(count === 1 ? envelope('<StopResponse/>') : body);
      }
    });
    const url = new URL(server.url);
    await soap.requestCommand(url, 'Stop', '<soap/>');
    await new Promise((resolve) => setImmediate(resolve));
    const error: unknown = await soap.requestCommand(url, 'ContinuousMove', '<soap/>').catch((cause: unknown) => cause);
    expect(count).toBe(3);
    expect(isOutcomeUnknown(error)).toBe(true);
    expect(isNoResponse(error)).toBe(false);
  });

  test('reports the HTTP status when an error response is not XML', async () => {
    await expect(request(500, 'oops')).rejects.toThrow(/^500 Internal Server Error$/);
  });

  test.each(['', '<html>', envelope('<OtherResponse/>')])('rejects the unusable response %p', async (body) => {
    await expect(request(200, body)).rejects.toThrow();
  });

  test('accepts any characters in credentials but still guards other values', () => {
    expect(soap.isInvalidCredential('p<ä>&"')).toBe('');
    expect(soap.isInvalidCredential(undefined)).toBe('');
    expect(soap.isInvalidCredential(5)).not.toBe('');
    expect(soap.isInvalidValue('p<ä>', 'string')).not.toBe('');
  });
});
