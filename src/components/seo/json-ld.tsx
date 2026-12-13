


import type { ReactElement } from 'react';

/** Escape `<` so embedded data can never terminate the <script> element. */
function serialize(schema: object): string {
  return JSON.stringify(schema).replace(/</g, '\\u003c');
}

export function JsonLd({ schema }: { schema: object }): ReactElement {
  return (
    <script
      type="application/ld+json"
      // eslint-disable-next-line react/no-danger -- inline JSON-LD, escaped above
      dangerouslySetInnerHTML={{ __html: serialize(schema) }}
    />
  );
}
