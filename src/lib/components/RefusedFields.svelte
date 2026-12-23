<script lang="ts">
  // One announcement for a form that was sent with fields to change, since each field's message is read with its field.
  let { errors, besides, refused }: { errors: Record<string, string>; besides: readonly string[]; refused: string } = $props();
  const count = $derived(Object.keys(errors).filter(field => !besides.includes(field)).length);
</script>

{#if count > 0}<p class="error" role="alert">{refused}. Change the {count === 1 ? 'field' : `${count} fields`} with a message.</p>{/if}
