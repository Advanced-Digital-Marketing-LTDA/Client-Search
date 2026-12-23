<script lang="ts">
  import LegalPage from '#lib/components/LegalPage.svelte';
  import PrivacyEmail from '#lib/components/PrivacyEmail.svelte';
  let { data } = $props();
  const legal = $derived(data.legal);
</script>

<LegalPage title="Política de Privacidade" lang="pt-BR" version={data.version} versionLabel="Versão" other={{ href: '/privacy', label: 'In English', lang: 'en' }}>
  <p>Esta política explica quais dados pessoais o ClientSearch trata, por que, por quanto tempo e como você exerce seus direitos pela Lei Geral de Proteção de Dados (LGPD, Lei 13.709/2018).</p>

  <h2>Quem é o responsável</h2>
  <p>{legal.name} ({legal.id}), {legal.address}, opera o ClientSearch e é a controladora dos seus dados pessoais.</p>
  <p>Nosso encarregado pelo tratamento de dados pessoais é {legal.dpoName}. Escreva para <PrivacyEmail address={data.privacyEmail} text={legal.privacyEmail} /> sobre qualquer ponto desta política.</p>

  <h2>O que tratamos, por que e por quanto tempo</h2>
  <div class="table">
    <table>
      <thead><tr><th scope="col">Dados</th><th scope="col">Para quê</th><th scope="col">Base legal</th><th scope="col">Guardados</th></tr></thead>
      <tbody>
        <tr><td>Seu e-mail, um hash da sua senha (Argon2id; nunca guardamos a senha em si), se você confirmou o e-mail, e qual versão destes termos você aceitou e quando</td><td>Para criar sua conta e permitir que você entre</td><td>Execução de contrato (art. 7º, V)</td><td>Até você excluir a conta</td></tr>
        <tr><td>Verificação em duas etapas: o segredo do seu app autenticador (criptografado), as chaves públicas das suas passkeys e os nomes que você dá a elas, e hashes dos seus códigos de recuperação</td><td>Para proteger sua conta</td><td>Execução de contrato (art. 7º, V)</td><td>Até você removê-los ou excluir a conta</td></tr>
        <tr><td>Chaves de provedores que você salva, no plano vitalício ou em um servidor próprio: as chaves de serviços de busca e de IA, como Perplexity ou Anthropic, guardadas criptografadas, e quando você salvou cada uma</td><td>Para rodar suas buscas e a IA nas suas próprias contas desses provedores</td><td>Execução de contrato (art. 7º, V)</td><td>Até você removê-las ou excluir a conta</td></tr>
        <tr><td>Seu perfil de negócio: seu setor, serviços, preços, onde você atua e links de trabalhos anteriores</td><td>Para sugerir frases para suas buscas, pontuar o que elas encontram e escrever ideias de resposta</td><td>Execução de contrato (art. 7º, V)</td><td>Até você excluir o perfil ou a conta</td></tr>
        <tr><td>Suas buscas salvas: o nome, o que você oferece, as frases de quem quer contratar, as frases a deixar de fora, os serviços de busca e os sites que usam, até quando a primeira execução olha para trás, com que frequência rodam, quais resultados você marcou como relevantes ou não e os títulos e resumos dos resultados que você marcou em uma prévia</td><td>Para rodar suas buscas e pontuar o que elas encontram</td><td>Execução de contrato (art. 7º, V)</td><td>Até você excluir a busca ou a conta; uma marcação em um resultado da sua lista também sai quando esse resultado é excluído</td></tr>
        <tr><td>Seu trabalho nos resultados: quais você abriu, contatou, ganhou, perdeu, ocultou ou salvou e quando os salvou, suas anotações, o valor que você ganhou e, nos que você marca como feitos, o que você fez, quando, para qual cliente e o link do seu próprio comentário, proposta ou post, quando você o informa</td><td>Para mostrar seus resultados, em que pé está cada um e o que você fez em cada um</td><td>Execução de contrato (art. 7º, V)</td><td>Com o resultado: até 90 dias depois que o ClientSearch o encontrou pela primeira vez ou, se você o salvou ou marcou como feito, até ele não estar mais salvo nem marcado como feito, se for depois, e você pode desfazer essa marcação enquanto ele não estiver em um relatório final de um cliente que você ainda tenha; ou até você excluir a conta</td></tr>
        <tr><td>Seus alertas por e-mail: com que frequência cada busca envia seus resultados, a hora, o dia e o fuso horário que você escolheu, quando você os ativou ou pausou, e quais resultados cada e-mail trouxe e quando foi enviado</td><td>Para enviar novos resultados por e-mail quando você pede, cada um uma única vez</td><td>Execução de contrato (art. 7º, V)</td><td>As configurações, até você desativar os e-mails ou excluir a busca ou a conta; o registro de um e-mail, até não restar nenhum dos seus resultados</td></tr>
        <tr><td>Suas notificações: para cada celular ou computador em que você as ativa, o tipo de navegador e de sistema, o endereço e as chaves que o serviço de notificações dele forneceu, quando você as ativou e quando uma falhou pela última vez; desde quando cada busca notifica você; e quais resultados cada notificação trouxe e quando foi enviada</td><td>Para avisar seus dispositivos de novos resultados quando você pede</td><td>Execução de contrato (art. 7º, V)</td><td>Um dispositivo, até você desativá-lo ou a sessão dele terminar; a configuração de uma busca, até você desativá-la ou excluir a busca ou a conta; o registro de uma notificação, até não restar nenhum dos seus resultados</td></tr>
        <tr><td>Sua conversa no Telegram, quando você conecta uma: o número dela, quando você a conectou, quando uma mensagem falhou pela última vez ou a conversa deixou de recebê-las, um hash do link que a conecta, e quais resultados cada mensagem trouxe e quando foi enviada</td><td>Para enviar novos resultados ao seu Telegram quando você pede, cada um uma única vez</td><td>Execução de contrato (art. 7º, V)</td><td>A conversa, até você desconectá-la ou excluir a conta; o link, até você usá-lo, ou um dia depois que ele expirar; o registro de uma mensagem, até não restar nenhum dos seus resultados</td></tr>
        <tr><td>Seus clientes: o nome que você dá a cada um, quais buscas são para ele, quantas tarefas de venda por dia você quer, a hora e o fuso horário em que as quer, se elas notificam você e chegam por e-mail e, para cada dia, quantas tarefas você quis, quais resultados foram escolhidos e quais resultados cada mensagem trouxe e quando foi enviada</td><td>Para escolher suas tarefas de venda para cada cliente e avisar você delas, uma vez por dia</td><td>Execução de contrato (art. 7º, V)</td><td>Até você excluir o cliente ou a conta; o registro de um dia, por pelo menos 90 dias e até não restar nenhum dos seus resultados</td></tr>
        <tr><td>Os relatórios mensais dos seus clientes: quais meses são finais, quando cada um passou a ser e o link que compartilha um relatório, quando você cria um. Um relatório mostra o que você marcou como feito para o cliente naquele mês. Qualquer pessoa a quem você der o link pode lê-lo</td><td>Para mostrar o que você fez para cada cliente e compartilhar isso quando você pedir</td><td>Execução de contrato (art. 7º, V)</td><td>O link, até você desativá-lo; o relatório, até você excluir o cliente ou a conta</td></tr>
        <tr><td>Suas comunidades: os subreddits, grupos e redes sociais de onde vêm seus resultados, quando cada uma foi adicionada e quantas interações comuns você quer antes de cada resposta de venda nela</td><td>Para ajudar você a participar de uma comunidade antes de vender nela</td><td>Execução de contrato (art. 7º, V)</td><td>Até você excluir a conta</td></tr>
        <tr><td>Quando seu workspace teve a prévia gratuita de uma busca</td><td>Para dar uma a cada workspace</td><td>Execução de contrato (art. 7º, V)</td><td>Até você excluir a conta</td></tr>
        <tr><td>Créditos e uso: cada crédito adicionado ao seu workspace ou descontado dele e, por dia e serviço de busca, as buscas enviadas, os posts do X lidos e os créditos usados</td><td>Para cobrar suas buscas e ideias de resposta e mostrar o que elas usaram</td><td>Execução de contrato (art. 7º, V)</td><td>Até você excluir a conta</td></tr>
        <tr><td>Seu plano e suas compras, no serviço hospedado: os identificadores que o Stripe deu a você e ao seu plano mensal, a situação do plano e quando ele renova ou termina, cada compra que você abriu, com o que era, o identificador dela no Stripe, quando você a abriu e como terminou, como você configurou a recarga automática e cada pacote que ela comprou, quando e como isso terminou</td><td>Para vender a você planos e pacotes de créditos</td><td>Execução de contrato (art. 7º, V)</td><td>Até você excluir a conta; os identificadores necessários para encerrar sua cobrança no Stripe, 30 dias depois de isso ser feito</td></tr>
        <tr><td>Sessões: um registro de cada dispositivo em que você está conectado</td><td>Para manter você conectado</td><td>Execução de contrato (art. 7º, V)</td><td>Até você sair ou a sessão expirar, no máximo 30 dias após sua última visita</td></tr>
        <tr><td>Links de acesso, de confirmação de e-mail e de redefinição de senha: seu e-mail e um hash do link</td><td>Para enviar o link que você pediu</td><td>Execução de contrato (art. 7º, V)</td><td>Até o link expirar, de 15 minutos a 24 horas</td></tr>
        <tr><td>Registro de acesso: sua conta, seu endereço IP, a página aberta e o horário, a cada requisição enquanto você está conectado</td><td>Exigido pelo Marco Civil da Internet (Lei 12.965/2014, art. 15)</td><td>Cumprimento de obrigação legal (art. 7º, II)</td><td>6 meses. O registro é sigiloso e só é entregue por ordem judicial.</td></tr>
        <tr><td>Registro de segurança: acessos, tentativas falhas e mudanças na forma de entrar, com seu e-mail, endereço IP, navegador e horário</td><td>Para detectar e investigar ataques a contas</td><td>Legítimo interesse em manter as contas seguras (art. 7º, IX)</td><td>6 meses</td></tr>
        <tr><td>Contadores de limite de requisições: um hash irreversível do seu endereço IP ou e-mail, com a contagem de requisições recentes</td><td>Para frear tentativas de adivinhar senhas e o abuso de e-mails</td><td>Legítimo interesse em manter as contas seguras (art. 7º, IX)</td><td>1 dia</td></tr>
        <tr><td>Logs do servidor: a página, o resultado e o tempo de cada requisição, o identificador da sua conta em algumas entradas e os detalhes de qualquer erro</td><td>Para encontrar e corrigir erros e ataques</td><td>Legítimo interesse em manter o serviço funcionando (art. 7º, IX)</td><td>Até a rotação de logs do servidor removê-los</td></tr>
      </tbody>
    </table>
  </div>
  <p>Excluímos os dados quando a finalidade é cumprida, como exige a LGPD (arts. 15 e 16). Uma rotina diária exclui sessões e links expirados, contadores de limite e registros com mais de 6 meses.</p>

  <h2>Posts públicos que o ClientSearch encontra</h2>
  <p>Para cada post, vaga ou trabalho público que um serviço de busca devolve para uma busca, e cada post no Hacker News, no Mastodon ou no Bluesky que contém a frase de uma busca, o ClientSearch guarda o link, o site, o título quando houver e a data da publicação. Nunca guarda o texto do post, os comentários nem a página do link, e nunca visita essa página. A prévia de uma busca mostra a você os mesmos dados do que ela encontra e só guarda, quando você salva a busca, os títulos e resumos dos resultados que você marcou.</p>
  <p>Quando uma busca encontra um post, uma IA, o Claude, da Anthropic, lê o título e o trecho que o serviço devolveu, para cada workspace cuja busca o encontrou, e o trecho é então descartado. Antes disso, o ClientSearch substitui os e-mails, telefones, nomes de usuário, links e nomes que seu software reconhece neles. Para cada workspace, o ClientSearch guarda o que a IA respondeu: o tipo de post, uma nota de 0 a 100 de quão provável é que o autor contrate o que a busca oferece, um resumo curto, e o lugar e o orçamento que o post informa. Quando alguém do workspace pede uma ideia de resposta, a IA a escreve a partir do título do resultado, dessas respostas, exceto a nota, da oferta da busca e do seu perfil de negócio, e o ClientSearch a guarda com o resultado. A nota só decide quais resultados são mostrados a quem fez a busca; nenhuma decisão sobre o autor é tomada com base nela.</p>
  <p>A base legal é o legítimo interesse (art. 7º, IX), para posts que os autores tornaram públicos (art. 7º, § 4º). Um resultado que nenhum workspace salvou nem marcou como feito é excluído 90 dias depois de o ClientSearch encontrá-lo, e um hash do link é guardado para que o mesmo post não seja encontrado de novo.</p>

  <h2>Quem trata dados para nós</h2>
  <ul>
    <li>{legal.hosting}: hospeda o app e o banco de dados.</li>
    <li>{legal.emailProvider}: entrega os e-mails que enviamos a você. Quando você ativa os alertas por e-mail, eles trazem o nome da sua busca ou do seu cliente e os novos resultados: títulos, links, sites, tipos, idades, notas e resumos.</li>
    <li>O Stripe, quando você compra o plano mensal ou créditos no serviço hospedado: recebe seu pagamento nas próprias páginas. Ele recebe de nós seu e-mail e o identificador do seu workspace, e de você o seu cartão; o ClientSearch nunca vê o cartão.</li>
    <li>Google, Mozilla, Microsoft ou Apple, conforme quem opera o serviço de notificações do navegador em que você as ativa: repassa suas notificações. Elas trazem o nome da sua busca ou do seu cliente e os títulos ou resumos, sites e notas dos novos resultados, criptografados para que só o seu navegador possa lê-los. O serviço recebe o endereço do seu navegador nele e quando cada uma foi enviada.</li>
    <li>O Telegram, quando você conecta uma conversa nele: entrega a você as mensagens do nosso bot. Elas trazem o nome da sua busca ou do seu cliente e os novos resultados: títulos, sites e notas, um resumo e links para eles no ClientSearch. Em um servidor próprio, é o seu próprio bot.</li>
    <li>Os serviços de busca em que suas buscas rodam (Perplexity, xAI, Bright Data, DataForSEO, Google Gemini, Parallel, You.com, Brave, Tavily e Exa): recebem as frases, os sites e as datas de cada busca, nunca seu e-mail ou sua conta. No plano vitalício ou em um servidor próprio, são as suas próprias contas nesses serviços.</li>
    <li>A Anthropic, que opera a IA: recebe seu perfil de negócio, sem os dados de contato que nosso software reconhece nele e só com a informação de que há ou não links; e a oferta e as frases das suas buscas, os títulos e trechos dos posts que elas encontram, os títulos e resumos dos resultados que você marcou e, de um resultado para o qual você pediu uma ideia de resposta, o título, o tipo, o resumo, o lugar e o orçamento, sem os dados de contato e nomes que nosso software reconhece, e nunca seu e-mail ou sua conta. No plano vitalício ou em um servidor próprio, é a sua própria conta nela.</li>
    <li>A Algolia, que opera a busca do Hacker News: recebe as frases e as datas de cada busca, nunca seu e-mail ou sua conta. Os servidores do Mastodon e o Bluesky não recebem nada das suas buscas: o ClientSearch lê os posts públicos deles e faz a comparação por conta própria.</li>
  </ul>
  <p>Não vendemos seus dados nem os compartilhamos para publicidade. Só os revelamos a autoridades quando a lei ou uma ordem judicial exige.</p>

  <h2>Transferência internacional</h2>
  <p>Quando um dos fornecedores acima fica fora do Brasil, seus dados vão para esse país. A transferência para um país que a ANPD (Autoridade Nacional de Proteção de Dados) não reconheceu como adequado é feita com as cláusulas-padrão contratuais da ANPD. Peça uma cópia e enviamos em até 15 dias.</p>

  <h2>Cookies</h2>
  <p>O ClientSearch grava um único cookie, chamado <code>session</code>, quando você entra. Ele mantém você conectado, não pode ser lido por scripts da página e expira no máximo 30 dias após sua última visita. Não há cookies de análise, publicidade ou rastreamento. Quando você ativa as notificações, seu navegador também guarda um pequeno programa do ClientSearch que as mostra. O ClientSearch não registra quais links externos você abre.</p>

  <h2>Seus direitos</h2>
  <p>Pela LGPD (art. 18), você pode nos pedir para:</p>
  <ul>
    <li>confirmar se tratamos seus dados e dar acesso a eles;</li>
    <li>corrigir dados incompletos, inexatos ou desatualizados;</li>
    <li>anonimizar, bloquear ou eliminar dados desnecessários ou tratados em desconformidade com a lei;</li>
    <li>enviar seus dados a você ou a outro fornecedor em formato comum;</li>
    <li>informar com quem os compartilhamos;</li>
    <li>parar o tratamento baseado em legítimo interesse, quando você se opuser a ele;</li>
    <li>excluir sua conta e os dados nela.</li>
  </ul>
  <p>Nas <a href="/settings/privacy">configurações de privacidade</a> você pode baixar uma cópia dos seus dados, corrigir seu e-mail e o nome do workspace e excluir sua conta. Para qualquer outro pedido, envie um e-mail para <PrivacyEmail address={data.privacyEmail} text={legal.privacyEmail} /> a partir do endereço da sua conta. Confirmamos o recebimento e respondemos por completo em até 15 dias (art. 19).</p>
  <p>Ao excluir sua conta, o workspace que é seu, os resultados dele e seus dados de login são excluídos na hora. Em seguida, o ClientSearch faz o Stripe cancelar seu plano mensal e excluir você, com seu cartão, dos clientes dele; o Stripe mantém os registros do que você pagou. Os registros de acesso e de segurança mantêm suas entradas sobre você até completarem 6 meses, porque a lei exige o registro de acesso e o registro de segurança protege as outras contas. No serviço hospedado, backups criptografados mantêm seus dados por até mais 30 dias e servem só para restaurar o serviço.</p>
  <p>Você também pode reclamar à ANPD.</p>

  <h2>Segurança</h2>
  <p>As senhas são protegidas com Argon2id, os segredos dos apps autenticadores são criptografados e toda conexão usa HTTPS. Você pode ativar a verificação em duas etapas com um app autenticador, uma passkey ou ambos; administradores são obrigados. Se um incidente de segurança puder causar dano relevante a você, comunicamos à ANPD em até 3 dias úteis após tomarmos conhecimento e avisamos você sem demora injustificada.</p>

  <h2>Idade</h2>
  <p>O ClientSearch é para pessoas com 18 anos ou mais, que o usam no seu negócio ou trabalho.</p>

  <h2>Mudanças</h2>
  <p>Quando mudamos esta política, a versão muda, e você vê e aceita a nova versão antes de continuar usando o ClientSearch.</p>
</LegalPage>
