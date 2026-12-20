import AsyncStorage from '@react-native-async-storage/async-storage';
import {useEffect, useState} from 'react';
import {NativeModules, Pressable, Text, TextInput, View} from 'react-native';

const key = '@rnbox/injected-test';

export function InjectedProbe() {
  const [value, setValue] = useState('Cedar');
  const [result, setResult] = useState('idle');
  const [count, setCount] = useState(0);

  const [reads, setReads] = useState(0);
  const [stored, setStored] = useState('loading');
  useEffect(() => {
    let current = true;
    AsyncStorage.getItem(key).then(
      item => { if (current) setStored(item ?? 'empty'); },
      () => { if (current) setStored('error'); },
    );
    return () => { current = false; };
  }, []);

  async function readAgain() {
    try {
      setStored(await AsyncStorage.getItem(key) ?? 'empty');
    } catch {
      setStored('error');
    }
    setReads(n => n + 1);
  }

  async function run() {
    setResult('pending');
    try {
      const probe = NativeModules.InjectedProbe;
      if (!probe) {
        setResult('missing');
        return;
      }
      const response = await probe.echo(value);
      await AsyncStorage.setItem(key, value);
      setStored(await AsyncStorage.getItem(key) ?? 'empty');
      setResult(typeof response === 'string' ? response : 'invalid');
      setCount(n => n + 1);
    } catch (error) {
      setResult(error instanceof Error ? error.message : 'failed');
    }
  }

  return <View style={{backgroundColor: 'white', padding: 6}}>
    <View style={{flexDirection: 'row', alignItems: 'center', gap: 12}}>
      <Text testID="injected-revision" style={{color: 'black'}}>v1</Text>
      <TextInput testID="injected-input" value={value} onChangeText={setValue}
        style={{flex: 1, color: 'black', height: 44}} autoCorrect={false} />
      <Pressable testID="injected-run" accessibilityRole="button" onPress={run} disabled={stored === 'loading' || result === 'pending'}
        style={{padding: 12}}><Text style={{color: 'blue'}}>Echo</Text></Pressable>
      <Pressable testID="injected-read" accessibilityRole="button" onPress={readAgain}
        style={{padding: 8}}><Text style={{color: 'blue'}}>Read</Text></Pressable>
      <Text testID="injected-reads" style={{color: 'black'}}>{reads}</Text>
      <Text testID="injected-count" style={{color: 'black'}}>{count}</Text>
    </View>
    <Text testID="injected-probe" style={{color: 'black'}}>{result}</Text>
    <Text testID="injected-storage" style={{color: 'black'}}>{stored}</Text>
  </View>;
}
