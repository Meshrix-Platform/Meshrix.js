<template>
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="150 0 320 320"
    fill="none"
    shape-rendering="geometricPrecision"
    aria-hidden="true"
    focusable="false"
  >
    <defs>
      <mask
        id="meshrix-js-mark-outside-gateway"
        x="190"
        y="25"
        width="240"
        height="270"
        maskUnits="userSpaceOnUse"
        class="meshrix-js-mark__mask"
      >
        <rect x="190" y="25" width="240" height="270" fill="white" />
        <path d="M277.4 272V165A32.6 32.6 0 0 1 342.6 165V272Z" fill="black" />
      </mask>
    </defs>

    <rect x="150" y="0" width="320" height="320" fill="var(--bg-inset)" />

    <g stroke="var(--text-primary)" stroke-linecap="round" stroke-linejoin="round">
      <g mask="url(#meshrix-js-mark-outside-gateway)">
        <path
          d="M214.954 99.875 301.123 50.125M318.877 50.125 405.046 99.875M206.077 115.25V214.75M413.923 115.25V214.75M214.954 230.125 280 267.679M405.046 230.125 340 267.679"
          stroke-width="3.6"
        />
        <path
          d="M214.954 110.125 405.046 219.875M405.046 110.125 214.954 219.875"
          stroke-width="3.4"
        />
      </g>

      <path d="M280 267.679V165A30 30 0 0 1 340 165V267.679" stroke-width="4.8" />
      <path
        d="M310 34.75 318.877 39.875v10.25L310 55.25l-8.877-5.125v-10.25ZM206.077 94.75 214.954 99.875v10.25l-8.877 5.125-8.877-5.125v-10.25ZM413.923 94.75 422.8 99.875v10.25l-8.877 5.125-8.877-5.125v-10.25ZM206.077 214.75 214.954 219.875v10.25l-8.877 5.125-8.877-5.125v-10.25ZM413.923 214.75 422.8 219.875v10.25l-8.877 5.125-8.877-5.125v-10.25Z"
        stroke-width="3.6"
      />
    </g>
  </svg>
</template>

<style scoped>
.meshrix-js-mark__mask {
  mask-type: luminance;
}
</style>
