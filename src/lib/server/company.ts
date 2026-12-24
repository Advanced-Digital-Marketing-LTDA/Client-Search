/** Each detail the privacy policy and terms name about the company that runs ClientSearch. */
export type CompanyDetails = Record<'name' | 'id' | 'address' | 'privacyEmail' | 'dpoName' | 'hosting' | 'emailProvider', string>;

/**
 * The company details shown on the privacy policy and terms, in English and Portuguese (LGPD arts. 9 and 41). This is
 * the one place to set them. Each value is one line of plain text, up to 200 characters, without < or >; the server
 * refuses to start with one missing or malformed.
 *
 * Whoever runs their own copy of ClientSearch sets their own details here. The privacy policy says transfers to a
 * country the ANPD has not recognized as adequate run under the ANPD standard contractual clauses, so have those
 * clauses in the contract with each such provider before going live. Once users have accepted the terms, a change to a
 * detail here or to either page's text needs a new LEGAL_VERSION in legal.ts, which makes every user accept again.
 */
export const COMPANY: CompanyDetails = {
  /** The company's legal name. */
  name: 'Advanced Digital Marketing LTDA',
  /** Its registration. */
  id: 'CNPJ 68.425.709/0001-72',
  /** Its postal address on one line. */
  address: 'Av. Paulista, 777, andar 15, conj. 15, sala 3408, São Paulo, SP, 01311-914, Brasil',
  /** Where users send privacy requests and reach the encarregado. Someone must answer within 15 days. */
  privacyEmail: 'contact@advanceddigitalmarketingltda.com',
  /** The encarregado (data protection officer): a person's name, or a company's with the person who
   * answers for it, since ANPD Resolution 18/2024 (art. 9) asks for both names. */
  dpoName: 'Advanced Digital Marketing LTDA (Andrew Philip Weilbacher)',
  /** The hosting provider and the country the server is in. */
  hosting: 'Contabo GmbH, France',
  /** The SMTP provider behind SMTP_URL and its country. */
  emailProvider: 'Proton AG, Switzerland'
};
