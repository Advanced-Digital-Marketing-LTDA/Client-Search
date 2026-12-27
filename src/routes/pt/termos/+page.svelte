<script lang="ts">
  import LegalPage from '#lib/components/LegalPage.svelte';
  import { LIFETIME_CENTS, LIFETIME_PLACES, PLAN_CENTS, PLAN_CREDITS } from '#lib/pricing.js';
  const planCredits = PLAN_CREDITS.toLocaleString('pt-BR');
  const price = (cents: number) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'USD' });
  let { data } = $props();
  const legal = $derived(data.legal);
</script>

<LegalPage title="Termos de Uso" lang="pt-BR" version={data.version} versionLabel="Versão" other={{ href: '/terms', label: 'In English', lang: 'en' }}>
  <p>Estes termos são um acordo entre você e {legal.name} ({legal.id}), {legal.address}, que opera o ClientSearch. Você os aceita na página exibida antes do primeiro uso da sua conta, e o app fica fechado para você até aceitar. A <a href="/pt/privacidade">Política de Privacidade</a> explica como tratamos seus dados.</p>

  <h2>1. Quem pode usar o ClientSearch</h2>
  <p>Você precisa ter 18 anos ou mais e usar o ClientSearch no seu negócio ou trabalho. Você guarda seus dados de acesso só para si e responde pelo que acontece na sua conta.</p>

  <h2>2. O que o ClientSearch faz</h2>
  <p>O ClientSearch pede a serviços de busca posts, vagas e trabalhos públicos em que alguém quer contratar, e mostra cada um com um link. Ele nunca visita, entra ou publica nos sites em que eles estão. Você abre o link e responde com a sua própria conta naquele site.</p>
  <p>Os resultados vêm do que os serviços de busca retornam. Não verificamos o que as páginas dos links dizem, e um resultado não é promessa de trabalho.</p>

  <p>A busca no mapa lista empresas do Google Maps para você oferecer seus serviços a elas. Ela mostra o que o Google Maps diz sobre cada uma, e nós não verificamos isso. Quando você acompanha uma busca no mapa, o ClientSearch percorre o lugar dela uma vez por dia e usa créditos para cada empresa que lê e que antes não aparecia lá, até o máximo que você definir, até você deixar de acompanhá-la.</p>
  <p>Quando você verifica sites, o ClientSearch abre a página inicial de cada empresa e uma IA dá uma nota ao design dela a partir de duas imagens. A nota é a opinião da IA, e ela pode errar. Adicione apenas sites de empresas a que você possa oferecer seus serviços.</p>
  <p>A busca no Instagram lista empresas das contas públicas do Instagram que o Google mostra. Uma IA as escolhe pelo que o Google mostra de cada uma, e ela pode errar.</p>
  <p>A busca de vagas lista vagas dos anúncios que o Google Vagas mostra. Uma IA as escolhe e resume pelo texto, e ela pode errar, então leia o anúncio antes de responder.</p>

  <h2>3. Como você pode usar</h2>
  <ul>
    <li>Siga as regras de cada site em que responder.</li>
    <li>Siga a lei sobre mensagens e ligações de marketing do lugar onde está a pessoa ou empresa que você contatar.</li>
    <li>Não envie spam, não assedie as pessoas que encontrar e não contate quem pediu para não ser contatado.</li>
    <li>Não tente invadir o ClientSearch, sobrecarregá-lo ou contornar seus limites.</li>
    <li>Não revenda nem compartilhe o acesso à sua conta.</li>
  </ul>
  <p>Podemos suspender uma conta que descumpra estas regras.</p>

  <h2>4. Seus dados</h2>
  <p>O que você coloca no ClientSearch continua sendo seu. Usamos só para operar o serviço para você, como descreve a Política de Privacidade. Você pode baixar uma cópia ou excluir sua conta a qualquer momento nas <a href="/settings/privacy">configurações de privacidade</a>.</p>

  <h2>5. Planos e créditos</h2>
  <p>No serviço hospedado, as ideias de resposta, as buscas, as buscas no mapa, no Instagram e de vagas, as verificações de sites e a procura de posts para responder nas nossas próprias contas de provedores usam créditos. O plano mensal custa {price(PLAN_CENTS)} por mês e dá a você {planCredits} créditos para cada mês pago. Um pacote de créditos é pago uma única vez.</p>
  <p>Você pode ligar a recarga automática em <a href="/settings/billing">Plano e créditos</a>. Com ela, você nos autoriza a cobrar do cartão que salvou no Stripe o pacote que escolheu cada vez que seus créditos ficarem abaixo do número que você definiu, no máximo tantas vezes por mês do calendário quantas você definiu. Ela custa o mesmo que esse pacote custa quando você mesmo o compra. Ela para quando você a desliga, quando seu cartão é recusado, quando reembolsamos um pagamento de créditos, quando você compra um plano vitalício e quando você exclui sua conta.</p>
  <p>Cada mês começa com {planCredits} créditos do plano: os que você não usou no mês anterior expiram. Os créditos de um pacote nunca expiram. Os créditos do seu plano são usados antes deles.</p>
  <p>Enquanto seu workspace não tem créditos, as buscas dele em serviços de busca pagos esperam. Se também não houver um plano pago, todas as buscas dele esperam.</p>
  <p>O plano mensal é renovado a cada mês até você cancelar, o que pode ser feito a qualquer momento em <a href="/settings/billing">Plano e créditos</a>. Ele então vale até o fim do mês que você pagou. Quando você exclui sua conta, o plano termina na hora e os créditos que restam são perdidos.</p>
  <p>Quando reembolsamos um pagamento por inteiro, o que ele comprou termina: o que restar dos créditos dele ou o plano vitalício.</p>
  <p>O Stripe recebe seus pagamentos, nas próprias páginas. Nunca vemos seu cartão.</p>

  <h2>6. Planos vitalícios</h2>
  <p>Um plano vitalício custa {price(LIFETIME_CENTS)}, pagos uma única vez. Há {LIFETIME_PLACES.toLocaleString('pt-BR')} vagas. Suas buscas e a IA delas usam as chaves de provedores que você salva e, por isso, não consomem créditos, e os créditos que você ainda tiver não são usados nele. Se você tiver o plano mensal, ele termina imediatamente quando você compra um plano vitalício.</p>
  <p>Um plano vitalício dá acesso ao ClientSearch hospedado enquanto {legal.name} o operar. Se {legal.name} encerrar suas atividades, os planos vitalícios deixam de ser honrados e, a partir de então, o ClientSearch é oferecido apenas como software que você hospeda por conta própria.</p>

  <h2>7. Hospedagem própria</h2>
  <p>O código-fonte do ClientSearch está disponível sob a PolyForm Shield License 1.0.0. Quando você opera sua própria cópia, você é o operador e o controlador dos dados nela, e estes termos não se aplicam a ela.</p>

  <h2>8. Mudanças</h2>
  <p>Quando mudamos estes termos, a versão muda, e você vê e aceita a nova versão antes de continuar usando o ClientSearch. Se não aceitar, você pode excluir sua conta.</p>

  <h2>9. Lei aplicável</h2>
  <p>Estes termos seguem as leis do Brasil. Dúvidas podem ser enviadas para <a href="mailto:{legal.privacyEmail}">{legal.privacyEmail}</a>.</p>
</LegalPage>
