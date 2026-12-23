<script lang="ts">
  import type { HTMLButtonAttributes } from 'svelte/elements';

  // One of two answers, which a user can change but not take back, so they are the radios of a group rather than toggles.
  // Each still sends its answer as it is pressed; the arrow keys only move between them.
  type Props = { label?: string; labelledby?: string; about?: string; relevant: boolean | null | undefined; button: (relevant: boolean) => HTMLButtonAttributes };
  let { label, labelledby, about = '', relevant, button }: Props = $props();
  const ANSWERS = [
    { value: true, name: 'Relevant' },
    { value: false, name: 'Not relevant' }
  ];

  function move(event: KeyboardEvent & { currentTarget: HTMLButtonElement }) {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const { nextElementSibling, previousElementSibling } = event.currentTarget;
    ((nextElementSibling ?? previousElementSibling) as HTMLButtonElement).focus();
  }
</script>

<div role="radiogroup" aria-label={label} aria-labelledby={labelledby} class="bar">
  {#each ANSWERS as { value, name } (value)}
    <button {...button(value)} role="radio" aria-checked={relevant === value} aria-label={about ? `${name}: ${about}` : undefined} onkeydown={move}>{name}</button>
  {/each}
</div>

<style>
  .bar { justify-content: flex-start; }
</style>
