<?php
unset($CFG);
global $CFG;
$CFG = new stdClass();
$CFG->dbtype = 'pgsql';
$CFG->dblibrary = 'native';
$CFG->dbhost = '127.0.0.1';
$CFG->dboptions = ['dbport' => 55432];
$CFG->dbname = 'site0';
$CFG->dbuser = 'postgres';
$CFG->dbpass = 'bench';
$CFG->prefix = 'mdl_';
$CFG->wwwroot = 'http://localhost';
$CFG->dataroot = dirname(__DIR__) . '/mdata';
$CFG->directorypermissions = 0777;
$CFG->behat_wwwroot = 'http://127.0.0.1:8080';
$CFG->behat_dataroot = dirname(__DIR__) . '/bdata';
$CFG->behat_prefix = 'b_';
$CFG->behat_increasetimeout = 8;
$CFG->behat_profiles = ['chrome' => [
    'browser' => 'chrome',
    'capabilities' => ['extra_capabilities' => [
        'goog:chromeOptions' => ['binary' => 'CHROME_WRAPPER'],
    ]],
]];
for ($i = 1; $i <= WIDTH; $i++) {
    $CFG->behat_parallel_run[] = [
        'dbname' => "site$i",
        'wd_host' => "http://127.0.0.1:9444/$i",
    ];
}
require_once(__DIR__ . '/lib/setup.php');
