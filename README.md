<p align="center">
  <a href="https://primocms.org#gh-dark-mode-only" target="_blank">
    <img src="https://raw.githubusercontent.com/primocms/primo/master/static/logo.svg" alt="Primo" width="200px">
  </a>
  <a href="https://primocms.org#gh-light-mode-only" target="_blank">
    <img src="https://raw.githubusercontent.com/primocms/primo/master/static/logo-light.svg" alt="Primo" width="200px">
  </a>
</p>

<h3 align="center">The modern monolithic CMS</h3>
<p align="center">Primo makes it a blast to build pages, update content, and edit code - one block at a time.</p>

<p align="center">
    <a href="https://primocms.org/">Primocms.org</a> •
    <a href="https://discord.com/invite/DMQshmek8m">Discord</a> •
    <a href="https://docs.primocms.org/">Docs</a> •
    <a href="https://primocms.org#section-b18b744b-92ba-4bf9-96fd-4d86c0a842b8">Newsletter</a> •
    <a href="https://www.youtube.com/@primocms">YouTube</a>
</p>

![screenshot](https://github.com/primocms/primo/raw/master/screenshot-v2.png)

## ⭐ Why Primo? 

Traditional monolithic CMSs like WordPress, Drupal, and Joomla enable quick setup and easy content editing, but rely on antiquated and heavy development practices (often relying on plugins and third-party services to customize the site and add new components). Headless CMSs have popped up to modernize the view layer with modern development practices and frameworks, but have a poorer content editing experience due to their decoupling from the content layer.

Primo is a modern approach to the monolithic CMS that builds on the traditional monolith's benefits of a quick setup and easy content editing alongside the benefits of modern development (i.e. Svelte). These combine into a web publishing tool that is significantly easier and more fun to use for both technical and non-technical users and enables you to build faster, more secure, and more unique websites.

## ✨ Features

- Visual, on-page content editing
- Drag-and-drop page building with blocks
- Integrated development environment for blocks and pages
- Static site generation
- Real-time page collaboration
- Internationalization
- Multisite (1 server = infinity sites)
- Deploys to Github (i.e. any web host)

[Read more in the Docs](https://docs.primocms.org)

# How to self-host Primo
This fork runs Primo as a self-hosted Node 24 service. It uses Supabase for authentication, the database, and storage. Published sites are static files you can download or push to GitHub or GitLab.

Check out matching `builder` and `primo` revisions in sibling directories. Run `npm ci` and `npm run package` in `builder`. In `primo`, set the Supabase variables from `.env.example` before running `npm ci` and `npm run build`. Rebuild after changing those variables.

Set `ORIGIN` in `primo/.env` to the exact URL you open in your browser, such as `http://localhost:3000` for local use. Run `npm start` from `primo` to load that file at runtime. From the parent directory, use `node --env-file=primo/.env primo/build/index.js`. Plain `node primo/build/index.js` requires the runtime variables to be set in the shell.

For an existing database, back it up and apply the SQL files in `supabase/migrations` in filename order before starting the new service. For a fresh install, run the checked-in `primo_schema.sql`, which includes those changes.

The file manager uses the public `images` and `files` buckets. For the default 10 MiB upload limit, start the Node service with `BODY_SIZE_LIMIT=10M` or higher. If you set `PRIMO_ASSET_MAX_BYTES`, set the Node and reverse proxy body limits at least as high.

For queued builds without a Docker socket in Primo, use the [standalone renderer](../renderer/README.md) with Tinbase. In local-rendering mode, Git publishing requires a running Docker or Podman engine accessible to the Primo service account. Primo pulls its default `node:24-bookworm-slim` image when it is missing. You can also pull it before starting Primo. Set `PRIMO_BUILD_CONTAINER_RUNTIME=podman` to use Podman, or `PRIMO_BUILD_IMAGE` to select an already-installed Node image. Render containers receive page inputs over stdin, have no network access, and return rendered output over stdout. Primo fetches supported package dependencies from the npm CDN separately. Configure the Git destination as a server admin. Members with site access can then republish to the saved destination.

ZIP export uses the same server renderer when available. If the container runtime cannot start a render, Primo sends an authorized snapshot of the saved site to your browser, which renders it and creates the ZIP. Keep the editor tab open until the download starts.

Primo logs the engine check, image check, build, and export or publish stages to the server console with a shared build ID. If a ZIP falls back to browser compilation, the browser console warning includes the same ID and the reason.

Third-party services (all can be signed into with Github):

- A Node host with a container runtime for Primo and a static host for your published sites.

- A [**Supabase**](<https://supabase.com>) account to manage your server's authentication, database, and file storage.

- A [**Github**](<https://github.com>) account to deploy your sites to (unless you plan on manually downloading/uploading your site files to a host).


<!-- -->

## Installation

1. Ensure you have an account with all the services listed above.

2. Create a Supabase project and run this fork's [database schema](./primo_schema.sql) in its SQL editor.

3. Check out the matching Primo and builder revisions in sibling directories.

4. Configure the Primo app with your Supabase details from the API settings.

    - PUBLIC\_SUPABASE\_URL

    - PUBLIC\_SUPABASE\_PUBLIC\_KEY

    - PRIVATE\_SUPABASE\_PRIVATE\_KEY

![Environment Variables](https://dbfnrqvkgwkjkzqgnfrd.supabase.co/storage/v1/object/public/images/Screenshot%202023-05-06%20at%206.45.43%20PM.png)


5. Package the builder, build Primo, and start the Node service. Open the public Primo URL to finish setup.

6. The user account you create will be the server owner. You can manage all your server's data from the Supabase project dashboard.

7. Finally, go back to your Supabase project & set the Site URL to the URL of your Primo site (under Authentication > URL Configuration > Site URL).
<img width="750" alt="Screenshot 2023-07-11 at 12 44 26 PM" src="https://github.com/primocms/primo/assets/39444813/aff51c73-3935-4523-bf89-71f86f3f8f09">


For more details see this step-by-step installation [video guide](<https://www.youtube.com/watch?v=LEcKmhJsUzo>)

## Bases and Base Pages

Use **Bases** in the editor to define fields and manage records. Create an editor page for a template’s blocks, then open **Bases → Base Page settings** on that page. Choose a base, a route prefix, and a Text field with the URL slug in each English record. **Preview as** renders the selected record, including drafts, for users with site access.

Use the Svelte prop **record** in template blocks and page head code. Its **parent** and **ancestors** properties contain link metadata. For listings, add a **Base records** field to a block and use its field key as an array in code. Select **Current record** in a children query to list products in the category being rendered.

A base can point its parent field at another base on the same site, or at itself. Parent changes affect breadcrumbs and lists. Published URLs use the template’s prefix and each record’s slug. The next publish uses the latest saved values on published records.

Apply migration 202612020012 before restarting Primo. Rebuild Builder and Primo together and update all renderer workers for the new build snapshot and export format.

## Updating
You can merge upstream updates by clicking 'Sync fork' on your forked repository. Your updates will automatically deploy to your web host.
