/** Each detail the privacy policy and terms name about the company that runs ClientSearch. */
export type CompanyDetails = Record<'name' | 'id' | 'address' | 'privacyEmail' | 'dpoName' | 'hosting' | 'emailProvider', string | null>;

/**
 * The company details shown on the privacy policy and terms, in English and Portuguese (LGPD arts. 9 and 41). This is
 * the one place to set them: replace each null with the real value, on one line, before launch. Until then the pages
 * show the detail as not filled in yet, and every server start logs an error naming what is missing.
 *
 * Each value is one line of plain text, up to 200 characters, without < or >; the server refuses to start otherwise.
 * Whoever runs their own copy of ClientSearch sets their own details here. The privacy policy says transfers to a
 * country the ANPD has not recognized as adequate run under the ANPD standard contractual clauses, so have those
 * clauses in the contract with each such provider before going live. Once users have accepted the terms, a change to a
 * detail here or to either page's text needs a new LEGAL_VERSION in legal.ts, which makes every user accept again.
 */
export const COMPANY: CompanyDetails = {
  /** FILL IN: the company's legal name, such as "Advanced Digital Marketing LTDA". */
  name: null,
  /** FILL IN: its registration, such as "CNPJ 12.345.678/0001-90". */
  id: null,
  /** FILL IN: its postal address on one line. */
  address: null,
  /** FILL IN: where users send privacy requests and reach the encarregado, such as "privacy@example.com". Someone must answer within 15 days. */
  privacyEmail: null,
  /** FILL IN: the encarregado (data protection officer): a person's name, or a company's name when it is an outside firm. */
  dpoName: null,
  /** FILL IN: the hosting provider and the country the server is in, such as "Contabo GmbH, Germany". */
  hosting: null,
  /** FILL IN: the SMTP provider behind SMTP_URL and its country, such as "Example Mail Inc., United States". */
  emailProvider: null
};
