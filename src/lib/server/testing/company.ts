import type { CompanyDetails } from '../company.js';

/** Company details for tests, filled in, with spaces and an upper-case address to show they are cleaned up. */
export const TEST_COMPANY: CompanyDetails = {
  name: ' Example Servicos Digitais LTDA ',
  id: 'CNPJ 00.000.000/0001-91',
  address: 'Rua Exemplo, 100, Sao Paulo - SP, 01000-000, Brazil',
  privacyEmail: 'Privacy@ClientSearch.example',
  dpoName: 'Ana Exemplo',
  hosting: 'Example Hosting GmbH, Germany',
  emailProvider: 'Example Mail Inc., United States'
};

/** TEST_COMPANY as the app stores it once checked. */
export const CHECKED_TEST_COMPANY: CompanyDetails = { ...TEST_COMPANY, name: 'Example Servicos Digitais LTDA', privacyEmail: 'privacy@clientsearch.example' };
