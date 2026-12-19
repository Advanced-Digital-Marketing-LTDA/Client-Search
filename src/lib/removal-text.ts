/** The removal page's words in each language it is published in. */
export type Language = 'en' | 'pt';

export interface RemovalText {
  lang: string;
  title: string;
  intro: string;
  howItWorks: string;
  hashOnly: string;
  label: string;
  hint: string;
  submit: string;
  busy: string;
  urlRemoved: string;
  handleRemoved: string;
  alreadyListed: string;
  invalid: string;
  tooLong: string;
  wait: (minutes: number) => string;
  otherLanguage: { href: string; label: string; lang: string };
}

export const REMOVAL_TEXT: Record<Language, RemovalText> = {
  en: {
    lang: 'en',
    title: 'Remove a post or handle from ClientSearch',
    intro:
      'ClientSearch shows freelancers public posts in which someone wants to hire. It stores only each post’s link, title, a short snippet, its date and a score, and it never visits the site. If a post of yours appears, or you want your posts kept out, enter its link or your handle. You don’t need an account.',
    howItWorks: 'A link is removed at once from every ClientSearch account, saved copies included, and the post is never shown again. A handle keeps posts by that handle out of ClientSearch from now on.',
    hashOnly: 'The removal list keeps only a one-way hash of what you enter, so the list itself holds no link or handle.',
    label: 'Link to the post, or your handle',
    hint: 'Such as https://www.reddit.com/r/… or @yourname',
    submit: 'Remove from ClientSearch',
    busy: 'Removing…',
    urlRemoved: 'Done. This post is removed from ClientSearch and won’t be shown again.',
    handleRemoved: 'Done. Posts by this handle won’t appear in ClientSearch from now on.',
    alreadyListed: 'This was already on the removal list, so nothing more is needed.',
    invalid: 'Enter a link such as https://www.reddit.com/r/… or a handle such as @yourname.',
    tooLong: 'Use at most 2,048 characters.',
    wait: minutes => `Too many requests from your network. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`,
    otherLanguage: { href: '/pt/remocao', label: 'Em português', lang: 'pt-BR' }
  },
  pt: {
    lang: 'pt-BR',
    title: 'Remover uma publicação ou um perfil do ClientSearch',
    intro:
      'O ClientSearch mostra a freelancers publicações públicas em que alguém quer contratar. Ele guarda apenas o link de cada publicação, o título, um trecho curto, a data e uma pontuação, e nunca visita o site. Se uma publicação sua aparecer, ou se você quiser que suas publicações fiquem de fora, informe o link ou o seu perfil. Não é preciso ter conta.',
    howItWorks: 'Um link é removido na hora de todas as contas do ClientSearch, inclusive das cópias salvas, e a publicação nunca mais é mostrada. Um perfil mantém as publicações dele fora do ClientSearch daqui em diante.',
    hashOnly: 'A lista de remoção guarda apenas um hash irreversível do que você informar, então a lista não contém nenhum link ou perfil.',
    label: 'Link da publicação ou seu perfil',
    hint: 'Como https://www.reddit.com/r/… ou @seunome',
    submit: 'Remover do ClientSearch',
    busy: 'Removendo…',
    urlRemoved: 'Pronto. Esta publicação foi removida do ClientSearch e não será mostrada de novo.',
    handleRemoved: 'Pronto. Publicações deste perfil não vão mais aparecer no ClientSearch.',
    alreadyListed: 'Isto já estava na lista de remoção, então não é preciso fazer mais nada.',
    invalid: 'Informe um link como https://www.reddit.com/r/… ou um perfil como @seunome.',
    tooLong: 'Use no máximo 2.048 caracteres.',
    wait: minutes => `Muitas solicitações da sua rede. Tente de novo em ${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}.`,
    otherLanguage: { href: '/removal', label: 'In English', lang: 'en' }
  }
};
