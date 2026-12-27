import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { companiesIn, companyIn } from './profiles.js';

const result = (url: string, title = 'Kong Screen Printing (@kongscreenprinting)', snippet = 'We print') => ({ url, title, snippet });
const handleOf = (url: string) => companyIn(result(url))?.handle ?? null;

describe('companyIn', () => {
  it('reads a profile’s username, name, and the phone and email its result shows', () => {
    expect(companyIn(result('https://www.instagram.com/KongScreenPrinting/?hl=en', 'Kong Screen Printing (@kongscreenprinting) · Austin, TX', 'Apparel info@kong.com. WhatsApp (19) 99876-5432'))).toEqual({
      handle: 'kongscreenprinting',
      isProfile: true,
      name: 'Kong Screen Printing',
      title: 'Kong Screen Printing (@kongscreenprinting) · Austin, TX',
      text: 'Apparel info@kong.com. WhatsApp (19) 99876-5432',
      phone: '(19) 99876-5432',
      email: 'info@kong.com'
    });
  });

  it('names a profile by its title without what Google and Instagram add', () => {
    const nameOf = (title: string) => companyIn(result('https://instagram.com/kong', title))?.name;
    expect(nameOf('AustinScreenPrinting')).toBe('AustinScreenPrinting');
    expect(nameOf('Silk & Cia (@silk) • Instagram photos and videos')).toBe('Silk & Cia');
    expect(nameOf('Silk & Cia • Fotos e vídeos do Instagram')).toBe('Silk & Cia');
    expect(nameOf('Silk | Arte • Instagram')).toBe('Silk | Arte');
    expect(nameOf('(@silk) • Instagram')).toBeNull();
  });

  it('counts a post toward the account its link names, with no name, since its title is the post’s', () => {
    for (const kind of ['p', 'reel', 'tv']) expect(companyIn(result(`https://www.instagram.com/kong.print/${kind}/DAb1/`))).toMatchObject({ handle: 'kong.print', isProfile: false, name: null });
  });

  it('reads no company from a link that names no account', () => {
    for (const path of ['', 'p/DAb1/', 'reel/DAb1/', 'reels/DAb1/', 'tv/DAb1/', 'explore/tags/silk/', 'explore/', 'popular/silk/', 'stories/kong/1/', 'accounts/login/', 'kong/tagged/', 'kong/p/', 'a%20b/', `${'a'.repeat(31)}/`]) expect([path, handleOf(`https://www.instagram.com/${path}`)]).toEqual([path, null]);
    for (const host of ['help.instagram.com', 'notinstagram.com', 'instagram.com.evil.example', 'www.google.com']) expect(handleOf(`https://${host}/kong/`)).toBeNull();
    expect(handleOf('https://instagram.com/kong')).toBe('kong');
  });

  it('takes as a phone only a number with its area code', () => {
    const phoneOf = (snippet: string) => companyIn(result('https://instagram.com/kong', 'Kong', snippet))?.phone;
    expect(phoneOf('Tel +55 19 99876-5432 ou (19) 3232-1010')).toBe('+55 19 99876-5432');
    expect(phoneOf('wa.me/5519998765432')).toBe('5519998765432');
    expect(phoneOf('512-555-0147')).toBe('512-555-0147');
    for (const spaced of ['(19) 9 9876-5432', '19 9 9876-5432']) expect(phoneOf(`Zap ${spaced}`)).toBe(spaced);
    expect(phoneOf('Pix 123.456.789-09 Tel (19) 99876-5432')).toBe('(19) 99876-5432');
    for (const none of ['965 followers · 239 posts', 'CNPJ 12.345.678/0001-90', 'CNPJ 12345678000190', 'CPF 12345678909', 'cpf: 123.456.789-09', 'Ligue 3232-1010', 'Desde 12/05/2019', 'R$ 2.500-10.000', 'R$ 512.345-678.901', 'R$ 1234567890']) expect([none, phoneOf(none)]).toEqual([none, null]);
  });

  it('takes no digits of a username as a phone, and still finds the number beside it', async () => {
    const shown = (title: string, snippet: string) => companyIn(result('https://instagram.com/kong', title, snippet))?.phone;
    await fc.assert(
      fc.property(fc.stringMatching(/^[a-z_.]{0,8}\d{10,13}[a-z_.]{0,7}$/), username => {
        expect(shown(`Kong (@${username}) • Instagram`, `Fale com @${username}`)).toBeNull();
        expect(shown('Kong', `@${username} (19) 99876-5432`)).toBe('(19) 99876-5432');
      })
    );
  });
});

describe('companyIn’s email', () => {
  it('is the address alone, or null when none is shown', () => {
    const emailOf = (snippet: string) => companyIn(result('https://instagram.com/kong', 'Kong', snippet))?.email;
    expect(emailOf('Pedidos: vendas@silk.com.br/catalogo ou b@silk.com.br')).toBe('vendas@silk.com.br');
    expect(emailOf('Fale com @silk')).toBeNull();
    expect(companyIn(result('https://instagram.com/kong', 'Silk 19 99876-5432 a@b.com', 'Camisetas'))).toMatchObject({ phone: '19 99876-5432', email: 'a@b.com' });
  });
});

describe('companiesIn', () => {
  it('keeps each account once, by its profile, with the contacts any of its results shows', () => {
    const post = result('https://www.instagram.com/kong/p/A1/', 'New shirts', 'Call 512-555-0147');
    const profile = result('https://www.instagram.com/kong/', 'Kong (@kong)', 'Prints, hi@kong.com');
    const merged = { handle: 'kong', isProfile: true, name: 'Kong', title: 'Kong (@kong)', text: 'Prints, hi@kong.com', phone: '512-555-0147', email: 'hi@kong.com' };
    expect(companiesIn([post, profile])).toEqual([merged]);
    expect(companiesIn([profile, post])).toEqual([merged]);
    const nameless = result('https://www.instagram.com/kong/', '(@kong) • Instagram', 'Prints');
    expect(companiesIn([post, nameless])).toMatchObject([{ isProfile: true, name: null, text: 'Prints' }]);
    for (const results of [[nameless, profile], [profile, nameless]]) expect(companiesIn(results)).toMatchObject([{ isProfile: true, name: 'Kong', email: 'hi@kong.com' }]);
    expect(companiesIn([result('https://www.instagram.com/p/A1/')])).toEqual([]);
  });

  it('gives as many companies as there are accounts, whatever the order and repeats of the results', async () => {
    const handle = fc.stringMatching(/^[a-z][a-z0-9_]{3,20}z$/);
    await fc.assert(
      fc.property(fc.array(fc.tuple(handle, fc.boolean())), results => {
        const companies = companiesIn(results.map(([name, isPost]) => result(`https://www.instagram.com/${name}/${isPost ? 'p/A1/' : ''}`)));
        expect(companies.map(company => company.handle).sort()).toEqual([...new Set(results.map(([name]) => name))].sort());
        for (const company of companies) expect(company.isProfile).toBe(results.some(([name, isPost]) => name === company.handle && !isPost));
      })
    );
  });
});
