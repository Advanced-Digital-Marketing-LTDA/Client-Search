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
  urlRequested: string;
  handleRequested: string;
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
    howItWorks: 'A link is hidden at once from every ClientSearch account, saved copies included. Once a person at ClientSearch confirms the request, the post is deleted and never shown again. A handle keeps posts by that handle out of ClientSearch, after the same review.',
    hashOnly: 'Until the review, your request keeps what you entered. After it, the removal list keeps only a one-way hash, so the list itself holds no link or handle.',
    label: 'Link to the post, or your handle',
    hint: 'Such as https://www.reddit.com/r/… or @yourname',
    submit: 'Remove from ClientSearch',
    busy: 'Removing…',
    urlRequested: 'Done. This post is hidden in ClientSearch now and will be deleted once your request is reviewed.',
    handleRequested: 'Done. Posts by this handle will be kept out of ClientSearch once your request is reviewed.',
    alreadyListed: 'This was already requested, so nothing more is needed.',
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
    howItWorks: 'Um link é ocultado na hora de todas as contas do ClientSearch, inclusive das cópias salvas. Quando uma pessoa do ClientSearch confirmar o pedido, a publicação é apagada e nunca mais é mostrada. Um perfil mantém as publicações dele fora do ClientSearch, depois da mesma revisão.',
    hashOnly: 'Até a revisão, o seu pedido guarda o que você informou. Depois dela, a lista de remoção guarda apenas um hash irreversível, então a lista não contém nenhum link ou perfil.',
    label: 'Link da publicação ou seu perfil',
    hint: 'Como https://www.reddit.com/r/… ou @seunome',
    submit: 'Remover do ClientSearch',
    busy: 'Removendo…',
    urlRequested: 'Pronto. Esta publicação já está oculta no ClientSearch e será apagada quando o seu pedido for revisado.',
    handleRequested: 'Pronto. Publicações deste perfil ficarão fora do ClientSearch quando o seu pedido for revisado.',
    alreadyListed: 'Isto já foi pedido, então não é preciso fazer mais nada.',
    invalid: 'Informe um link como https://www.reddit.com/r/… ou um perfil como @seunome.',
    tooLong: 'Use no máximo 2.048 caracteres.',
    wait: minutes => `Muitas solicitações da sua rede. Tente de novo em ${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}.`,
    otherLanguage: { href: '/removal', label: 'In English', lang: 'en' }
  }
};
