export default {fullyParallel:true,testMatch:'categories.spec.mjs',timeout:90000,retries:0,
 reporter:[['dot'],['../step-probe.cjs']],use:{baseURL:'http://127.0.0.1:3000'}};
