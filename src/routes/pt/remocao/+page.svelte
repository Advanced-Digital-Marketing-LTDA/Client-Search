<script lang="ts">
  import RemovalPage from '#lib/components/RemovalPage.svelte';
  import { REMOVAL_TEXT } from '#lib/removal-text.js';
  let { form } = $props();
</script>

<RemovalPage text={REMOVAL_TEXT.pt} {form} />
