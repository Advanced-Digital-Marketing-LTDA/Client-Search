<script lang="ts">
  import '../app.css';
  let { children } = $props();
</script>

{@render children()}

<footer class="site-footer">
  <nav aria-label="Legal">
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/pt/privacidade" lang="pt-BR">Privacidade</a>
    <a href="/pt/termos" lang="pt-BR">Termos</a>
  </nav>
</footer>
