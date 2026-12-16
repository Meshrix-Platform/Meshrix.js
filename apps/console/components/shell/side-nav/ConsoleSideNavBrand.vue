<script setup lang="ts">
import MeshrixJsMark from "../../MeshrixJsMark.vue";
import { useConsoleSideNavContext } from "../../../composables/consoleSideNavContext";

defineOptions({ name: "ConsoleSideNavBrand" });

const { consoleState, msg, sideNavOpen } = useConsoleSideNavContext();
</script>

<template>
  <div class="brand-block" :class="{ 'is-loading': !consoleState }">
    <MeshrixJsMark class="brand-mark" />
    <div class="brand-text">
      <h1>Meshrix.js</h1>
      <p v-if="!consoleState" class="brand-subtitle">
        <span class="brand-loading-label" aria-live="polite">
          {{ msg.loading }}
          <span class="brand-loading-dots" aria-hidden="true">
            <span></span><span></span><span></span>
          </span>
        </span>
      </p>
    </div>
    <button v-if="sideNavOpen" class="side-global-action" type="button" :aria-label="msg.close" @click="sideNavOpen = false">
      <svg viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
        <path d="M6 6l12 12M6 18 18 6" />
      </svg>
    </button>
    <div v-if="!consoleState" class="brand-progress-bar" aria-hidden="true">
      <div class="brand-progress-fill"></div>
    </div>
  </div>
</template>
