<script lang="ts">
  /** Narrows a list of businesses to those one search brought. */
  let { value, searches }: { value: string; searches: { id: string; name: string }[] } = $props();
</script>

<label>
  Search
  <select name="search" {value}>
    <option value="">Every search</option>
    {#if value !== '' && !searches.some(search => search.id === value)}<option {value}>A search you no longer have</option>{/if}
    {#each searches as search (search.id)}<option value={search.id}>{search.name}</option>{/each}
  </select>
</label>
