<script lang="ts">
  // A "Learn more" button at the bottom of a card that opens a native
  // popover. It needs no script: the browser opens and closes the popover and
  // returns focus to the button. Without popover support, or in a reader that
  // ignores it, nothing on the page depends on reading the text.
  interface Props {
    /** Unique on the page; ties the button to its popover. */
    id: string;
    /** Button text. */
    label?: string;
    /** Heading inside the popover. */
    title?: string;
    /** The popover's text, one paragraph per item. */
    paragraphs: string[];
  }
  let { id, label = "Learn more", title = "", paragraphs }: Props = $props();
</script>

<div class="learn-more">
  <button
    type="button"
    class="btn-secondary learn-more-trigger"
    popovertarget={id}
  >
    {label}
  </button>
  <div {id} popover class="learn-more-popover">
    <button
      type="button"
      class="learn-more-close"
      popovertarget={id}
      popovertargetaction="hide"
    >
      Close
    </button>
    {#if title}<h2>{title}</h2>{/if}
    {#each paragraphs as paragraph, index (index)}
      <p>{paragraph}</p>
    {/each}
  </div>
</div>
