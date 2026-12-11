/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      keyframes: {
        "scan-sweep": {
          "0%, 100%": { transform: "translateY(0%)" },
          "50%": { transform: "translateY(112px)" },
        },
      },
      animation: {
        "scan-sweep": "scan-sweep 2.2s ease-in-out infinite",
      },
    },
  },
  plugins: [],
};
