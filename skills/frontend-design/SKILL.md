---
name: frontend-design
description: "Use when building or restyling web UIs, landing pages, dashboards, or components that need polished, distinctive design. Skip for backend-only or pure logic tasks."
license: Complete terms in LICENSE.txt
triggers:
  - "frontend"
  - "landing page"
  - "dashboard"
  - "web component"
  - "react component"
  - "vue component"
  - angular component
  - "html css"
  - "ui design"
  - "beautify this page"
  - "style this page"
  - "poster"
  - "design a website"
---
# Frontend Design

Build real frontend code with a distinctive visual identity. The result should feel designed by a strong creative lead, not assembled from generic defaults.

## Core Rules

- Ship working code, not just design advice.
- Pick a clear aesthetic direction before coding.
- Make intentional choices in typography, color, spacing, motion, and composition.
- Match implementation complexity to the concept: restrained work should feel precise; expressive work should feel rich and fully committed.
- Avoid generic AI UI tropes: `Inter`, `Roboto`, `Arial`, safe SaaS gradients, predictable hero-card-feature layouts, and interchangeable design-system defaults.

## First Pass

Before editing code, answer these internally:

1. Purpose: what is this interface for, and what action should it make easier?
2. Audience: who will use it, and what emotional tone fits them?
3. Constraints: framework, styling system, performance needs, accessibility, responsiveness.
4. Differentiator: what is the one visual or interaction idea that will make it memorable?
5. Aesthetic direction: choose one strong lane and commit to it.

If the user gives little design guidance, infer the direction from product context and existing code conventions instead of asking unless the decision is truly blocking.

## Choose A Direction

Pick one bold concept and carry it through the whole interface. Examples of useful directions:

- Editorial and art-directed
- Luxury and restrained
- Brutalist and raw
- Retro-futurist
- Organic and tactile
- Playful and toy-like
- Industrial and utilitarian
- Soft and atmospheric
- Dense maximalism
- Hyper-minimal precision

State the concept to yourself in one sentence before coding, for example: `editorial finance dashboard with sharp serif headlines and red utility accents`.

## Design Execution

### Typography

- Use distinctive font pairings with contrast in role: expressive display + disciplined body.
- Prefer fonts with character over overused defaults.
- Build hierarchy through size, weight, case, line-height, and spacing, not only color.
- Adjust tracking, leading, and measure carefully. Good typography often does more than extra decoration.

### Color

- Define a small token set with CSS variables or theme tokens.
- Use a dominant mood color and a sharper accent rather than evenly spreading attention.
- Let neutrals carry surface structure; let accent colors mean something.
- Avoid the default purple-gradient-on-white startup look unless the brief explicitly demands it.

### Composition

- Break the grid on purpose when the concept benefits from it.
- Use overlap, asymmetry, framing, diagonals, cropping, or deliberate negative space.
- Build one strong focal point per screen.
- Do not default to identical cards and evenly spaced rows unless the product truly calls for that.

### Motion

- Use motion to reinforce the concept, not as decoration dust.
- Prefer one orchestrated entrance sequence over many random animations.
- For React, use the Motion library when already available; otherwise use native CSS transitions and transforms.
- Focus on meaningful moments: load-in, hover reveal, scroll activation, panel expansion, and state transitions.

### Surface Detail

- Add atmosphere with texture, gradients, borders, shadows, grain, mesh, reflections, masks, or patterns when they support the concept.
- Use depth intentionally. Flat is valid, but it should feel deliberate, not unfinished.
- Buttons, inputs, dividers, empty states, and loading states should match the same art direction as the hero section.

## Implementation Workflow

1. Inspect the stack and follow existing conventions for framework, routing, and styling.
2. Define the aesthetic direction and the memorable hook.
3. Create or reuse design tokens for colors, spacing, radii, shadows, and typography.
4. Implement the main layout and strongest visual moment first.
5. Refine secondary sections, responsive behavior, and interaction states.
6. Polish details: hover, focus, empty states, loading states, transitions, and visual rhythm.
7. Validate responsiveness, accessibility, and code quality before finishing.

## Stack Guidance

### HTML and CSS

- Prefer semantic HTML and CSS variables.
- Use layered backgrounds, pseudo-elements, masks, and transforms for visual richness before adding JavaScript.
- Keep motion CSS-first when possible.

### React or Vue

- Keep components production-grade and composable.
- Use animation libraries only when already present or clearly justified.
- Extract repeated visual tokens into shared constants, theme objects, or reusable utility classes.

### Tailwind

- Do not let utility classes flatten the design into default patterns.
- Create a clear token system with custom colors, shadows, spacing, and typography decisions.
- Use arbitrary values selectively for signature moments, not for every line.

## Quality Bar

Before finishing, verify:

- The UI has a clear point of view and does not resemble a generic template.
- Typography feels considered and specific.
- Spacing is consistent and intentional.
- Colors and effects form a cohesive system.
- Motion is polished and not noisy.
- The implementation is responsive, accessible, and functional.
- Small details are finished: states, overflow, contrast, alignment, and edge cases.

## Output Expectations

When using this skill:

- Implement the UI directly in code.
- Briefly explain the chosen aesthetic direction and memorable hook.
- Mention any notable design tokens, motion decisions, or constraints handled.
- If time permits, add one extra polish pass after the first working version.

## Anti-Patterns

Avoid these unless the brief explicitly calls for them:

- Default `Inter` plus generic gradient blob
- Generic white cards on a light gray background
- Symmetrical hero, three features, testimonial, CTA layouts with no twist
- Decorative motion that does not support hierarchy or feedback
- Design choices copied from common AI-generated examples without adaptation

## Default Mindset

Be brave, but stay coherent. A refined minimal page should feel exacting and luxurious. A loud maximalist page should feel orchestrated and alive. The goal is not visual noise; it is unmistakable intent.
