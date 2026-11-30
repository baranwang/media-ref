import {
  createFakeOutboundClient as createCoreFakeOutboundClient,
  type FakeOutboundHandlers,
} from "@media-ref/core";

const MEDIA_DETAIL = /\/pgc\/view\/web\/media\?media_id=(9\d{8})$/;

/**
 * A Bilibili season fixture's year: the adapter reads it only from the media detail's premiere
 * date (#196), so the season carries a media_id that encodes the date for the fake below to answer.
 */
export function premieredOn(date: string) {
  return { media_id: Number(`9${date.slice(0, 10).replaceAll("-", "")}`) };
}

/** The core fake, answering the media detail lookup for every `premieredOn` media_id. */
export function createFakeOutboundClient(handlers: FakeOutboundHandlers = {}) {
  const { fetchExternal } = handlers;
  if (!fetchExternal) return createCoreFakeOutboundClient(handlers);
  return createCoreFakeOutboundClient({
    ...handlers,
    fetchExternal(request) {
      const digits = request.url.match(MEDIA_DETAIL)?.[1];
      if (!digits) return fetchExternal(request);
      const date = `${digits.slice(1, 5)}-${digits.slice(5, 7)}-${digits.slice(7, 9)}`;
      return {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          code: 0,
          message: "success",
          result: { media_id: Number(digits), publish: { pub_date: date } },
        }),
        url: request.url,
      };
    },
  });
}
