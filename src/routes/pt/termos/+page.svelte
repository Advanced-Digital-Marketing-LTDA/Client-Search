<script lang="ts">
  import LegalPage from '#lib/components/LegalPage.svelte';
  import PrivacyEmail from '#lib/components/PrivacyEmail.svelte';
  let { data } = $props();
  const legal = $derived(data.legal);
</script>

<LegalPage title="Termos de Uso" lang="pt-BR" version={data.version} versionLabel="Versão" other={{ href: '/terms', label: 'In English', lang: 'en' }}>
  <p>Estes termos são um acordo entre você e {legal.name} ({legal.id}), {legal.address}, que opera o ClientSearch. Você os aceita na página exibida antes do primeiro uso da sua conta, e o app fica fechado para você até aceitar. A <a href="/pt/privacidade">Política de Privacidade</a> explica como tratamos seus dados.</p>

  <h2>1. Quem pode usar o ClientSearch</h2>
  <p>Você precisa ter 18 anos ou mais e usar o ClientSearch no seu negócio ou trabalho. Você guarda seus dados de acesso só para si e responde pelo que acontece na sua conta.</p>

  <h2>2. O que o ClientSearch faz</h2>
  <p>O ClientSearch pede a serviços de busca posts, vagas e trabalhos públicos em que alguém quer contratar, e mostra cada um com um link. Ele nunca visita, entra ou publica nos sites que mostra. Você abre o link e responde com a sua própria conta naquele site.</p>
  <p>Os resultados vêm do que os serviços de busca retornam. Não verificamos o que as páginas dos links dizem, e um resultado não é promessa de trabalho.</p>

  <h2>3. Como você pode usar</h2>
  <ul>
    <li>Siga as regras de cada site em que responder.</li>
    <li>Não envie spam, não assedie as pessoas que encontrar e não contate quem pediu para não ser contatado.</li>
    <li>Não tente invadir o ClientSearch, sobrecarregá-lo ou contornar seus limites.</li>
    <li>Não revenda nem compartilhe o acesso à sua conta.</li>
  </ul>
  <p>Podemos suspender uma conta que descumpra estas regras.</p>

  <h2>4. Seus dados</h2>
  <p>O que você coloca no ClientSearch continua sendo seu. Usamos só para operar o serviço para você, como descreve a Política de Privacidade. Você pode baixar uma cópia ou excluir sua conta a qualquer momento nas <a href="/settings/privacy">configurações de privacidade</a>.</p>

  <h2>5. Planos vitalícios</h2>
  <p>Um plano vitalício dá acesso ao ClientSearch hospedado enquanto {legal.name} o operar. Se {legal.name} encerrar suas atividades, os planos vitalícios deixam de ser honrados e, a partir de então, o ClientSearch é oferecido apenas como software que você hospeda por conta própria.</p>

  <h2>6. Hospedagem própria</h2>
  <p>O código-fonte do ClientSearch está disponível sob a PolyForm Shield License 1.0.0. Quando você opera sua própria cópia, você é o operador e o controlador dos dados nela, e estes termos não se aplicam a ela.</p>

  <h2>7. Mudanças</h2>
  <p>Quando mudamos estes termos, a versão muda, e você vê e aceita a nova versão antes de continuar usando o ClientSearch. Se não aceitar, você pode excluir sua conta.</p>

  <h2>8. Lei aplicável</h2>
  <p>Estes termos seguem as leis do Brasil. Dúvidas podem ser enviadas para <PrivacyEmail address={data.privacyEmail} text={legal.privacyEmail} />.</p>
</LegalPage>
