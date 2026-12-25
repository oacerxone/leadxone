<?php
// Copy this file to config.php and fill it in. config.php is never sent to visitors.
return [
    // From Leadxone: Integrations, Public collector, Show key.
    'key' => '',

    // Where submissions wait until Leadxone collects them.
    // Leave empty to use an SQLite file in the data folder next to this script.
    // MySQL example: 'mysql:host=localhost;dbname=leads;charset=utf8mb4'
    'dsn' => '',
    'user' => '',
    'password' => '',

    // Set to true only if this site is behind a proxy you control that sets X-Forwarded-For.
    'behind_proxy' => false,

    // Anything not collected within this many days is deleted.
    'keep_days' => 30,
];
